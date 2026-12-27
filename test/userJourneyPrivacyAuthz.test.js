import { setTimeout as delay } from "timers/promises";
import express from "express";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import request from "supertest";
import { MongoMemoryServer } from "mongodb-memory-server";

import User from "../src/models/User.js";
import AuditLog, { AUDIT_ACTIONS } from "../src/models/AuditLog.js";
import UserJourneyEvent from "../src/models/user-journey-event.js";
import userJourneyRoutes from "../src/routes/analytics/user-journey.js";
import { sanitizeAnalyticsPage } from "../src/services/analytics/journey-tracking-service.js";

const JWT_SECRET = process.env.JWT_SECRET || "deenbridge-dev-only-secret";

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/analytics/journey", userJourneyRoutes);
  return app;
}

const waitForAudit = async (filter, timeoutMs = 3000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const doc = await AuditLog.findOne(filter).lean();
    if (doc) return doc;
    await delay(40);
  }
  return null;
};

describe("Journey aggregate analytics authorization, privacy & cohort suppression (#631)", () => {
  let mongoServer;
  let app;
  let student;
  let otherStudent;
  let mentor;
  let adminNo2FA;
  let admin2FA;
  let studentToken;
  let mentorToken;
  let adminNo2FAToken;
  let admin2FAToken;

  beforeAll(async () => {
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    app = buildApp();

    student = await User.create({
      name: "Student One",
      email: "student1.j631@example.com",
      password: "Password123!",
      role: "student",
      isVerified: true,
    });
    otherStudent = await User.create({
      name: "Student Two",
      email: "student2.j631@example.com",
      password: "Password123!",
      role: "student",
      isVerified: true,
    });
    mentor = await User.create({
      name: "Mentor One",
      email: "mentor1.j631@example.com",
      password: "Password123!",
      role: "mentor",
      isVerified: true,
    });
    adminNo2FA = await User.create({
      name: "Admin No 2FA",
      email: "admin.no2fa.j631@example.com",
      password: "Password123!",
      role: "admin",
      isVerified: true,
    });
    admin2FA = await User.create({
      name: "Admin Verified",
      email: "admin.2fa.j631@example.com",
      password: "Password123!",
      role: "admin",
      isVerified: true,
      twoFactor: { enabled: true },
    });

    studentToken = jwt.sign({ userId: student._id }, JWT_SECRET);
    mentorToken = jwt.sign({ userId: mentor._id }, JWT_SECRET);
    adminNo2FAToken = jwt.sign({ userId: adminNo2FA._id }, JWT_SECRET);
    admin2FAToken = jwt.sign({ userId: admin2FA._id, is2FAVerified: true }, JWT_SECRET);
  }, 60000);

  afterAll(async () => {
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }
    if (mongoServer) {
      await mongoServer.stop();
    }
  });

  afterEach(async () => {
    await UserJourneyEvent.deleteMany({});
  });

  test("enforces role matrix across anonymous, student, mentor, admin (no-2FA), and admin (2FA)", async () => {
    const aggregateEndpoints = [
      "/api/analytics/journey/summary",
      "/api/analytics/journey/patterns",
      "/api/analytics/journey/page-stats",
      "/api/analytics/journey/admin/all",
    ];

    for (const ep of aggregateEndpoints) {
      expect((await request(app).get(ep)).status).toBe(401);
      expect((await request(app).get(ep).set("Authorization", `Bearer ${studentToken}`)).status).toBe(403);
      expect((await request(app).get(ep).set("Authorization", `Bearer ${mentorToken}`)).status).toBe(403);
      expect((await request(app).get(ep).set("Authorization", `Bearer ${adminNo2FAToken}`)).status).toBe(403);
      const ok = await request(app).get(ep).set("Authorization", `Bearer ${admin2FAToken}`);
      expect(ok.status).toBe(200);
      expect(ok.body.success).toBe(true);
    }
  });

  test("personal GET /api/analytics/journey is strictly self-scoped and ignores userId override", async () => {
    await UserJourneyEvent.create([
      {
        userId: student._id,
        sessionId: "s-own",
        eventType: "page_visit",
        page: "/dashboard?token=secret-jwt-123",
        userAgent: "SecretBrowser/1.0",
        ipHash: "deadbeef12345678",
        metadata: { token: "leaked", query: { resetCode: "9999" }, section: "overview" },
      },
      {
        userId: otherStudent._id,
        sessionId: "s-other",
        eventType: "page_visit",
        page: "/private-other-user",
      },
    ]);

    const res = await request(app)
      .get(`/api/analytics/journey?userId=${otherStudent._id}`)
      .set("Authorization", `Bearer ${studentToken}`);

    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    const ev = res.body.data[0];
    expect(ev.page).toBe("/dashboard");
    expect(ev.userAgent).toBeUndefined();
    expect(ev.ipHash).toBeUndefined();
    expect(ev.metadata).toEqual({ section: "overview" });
    expect(JSON.stringify(res.body)).not.toContain("secret-jwt-123");
    expect(JSON.stringify(res.body)).not.toContain("deadbeef12345678");
    expect(JSON.stringify(res.body)).not.toContain("private-other-user");
  });

  test("suppresses small cohorts (< 5 users) across summary, patterns, and page-stats", async () => {
    // 2 distinct users across 8 sessions (tests that 1-2 users with many sessions cannot bypass k-anonymity).
    const smallEvents = [];
    for (let i = 0; i < 4; i++) {
      smallEvents.push(
        { userId: student._id, sessionId: `stu1-s${i}`, eventType: "page_visit", page: "/home", createdAt: new Date(Date.now() - 2000) },
        { userId: student._id, sessionId: `stu1-s${i}`, eventType: "page_visit", page: "/secret-course/507f1f77bcf86cd799439011", createdAt: new Date(Date.now() - 1000) },
        { userId: otherStudent._id, sessionId: `stu2-s${i}`, eventType: "page_visit", page: "/home", createdAt: new Date(Date.now() - 2000) },
        { userId: otherStudent._id, sessionId: `stu2-s${i}`, eventType: "page_visit", page: "/secret-course/507f1f77bcf86cd799439011", createdAt: new Date(Date.now() - 1000) }
      );
    }
    await UserJourneyEvent.create(smallEvents);

    const summaryRes = await request(app)
      .get("/api/analytics/journey/summary")
      .set("Authorization", `Bearer ${admin2FAToken}`);
    expect(summaryRes.status).toBe(200);
    expect(summaryRes.body.data.suppressed).toBe(true);
    expect(summaryRes.body.data.totalEvents).toBe(0);
    expect(summaryRes.body.data.reason).toBe("cohort_below_minimum_threshold");

    const patternsRes = await request(app)
      .get("/api/analytics/journey/patterns")
      .set("Authorization", `Bearer ${admin2FAToken}`);
    expect(patternsRes.status).toBe(200);
    expect(patternsRes.body.data).toEqual([]);

    const pageStatsRes = await request(app)
      .get("/api/analytics/journey/page-stats")
      .set("Authorization", `Bearer ${admin2FAToken}`);
    expect(pageStatsRes.status).toBe(200);
    expect(pageStatsRes.body.data).toEqual([]);
  });

  test("returns sanitized aggregates and records audit log once cohort >= 5 users", async () => {
    const cohortEvents = [];
    for (let i = 0; i < 5; i++) {
      const uid = new mongoose.Types.ObjectId();
      cohortEvents.push(
        { userId: uid, sessionId: `cohort-s${i}`, eventType: "page_visit", page: "/courses?ref=secret123", createdAt: new Date(Date.now() - 2000) },
        { userId: uid, sessionId: `cohort-s${i}`, eventType: "page_visit", page: `/courses/${uid.toString()}`, createdAt: new Date(Date.now() - 1000) }
      );
    }
    await UserJourneyEvent.create(cohortEvents);

    const summaryRes = await request(app)
      .get("/api/analytics/journey/summary")
      .set("Authorization", `Bearer ${admin2FAToken}`);
    expect(summaryRes.status).toBe(200);
    expect(summaryRes.body.data.suppressed).toBe(false);
    expect(summaryRes.body.data.uniqueUsers).toBe(5);
    expect(summaryRes.body.data.totalEvents).toBe(10);

    const patternsRes = await request(app)
      .get("/api/analytics/journey/patterns")
      .set("Authorization", `Bearer ${admin2FAToken}`);
    expect(patternsRes.status).toBe(200);
    expect(patternsRes.body.data).toEqual([{ from: "/courses", to: "/courses/:id", count: 5 }]);

    const statsRes = await request(app)
      .get("/api/analytics/journey/page-stats")
      .set("Authorization", `Bearer ${admin2FAToken}`);
    expect(statsRes.status).toBe(200);
    expect(statsRes.body.data.map((r) => r.page).sort()).toEqual(["/courses", "/courses/:id"]);
    expect(JSON.stringify(statsRes.body)).not.toContain("secret123");

    const audit = await waitForAudit({
      action: AUDIT_ACTIONS.ANALYTICS_JOURNEY_ACCESSED,
      actor: admin2FA._id,
    });
    expect(audit).toBeTruthy();
    expect(audit.metadata.endpoint).toContain("/api/analytics/journey/");
  });

  test("rejects oversized (> 90 day) or invalid date ranges with 400", async () => {
    const tooWide = await request(app)
      .get("/api/analytics/journey/summary?startDate=2025-01-01&endDate=2025-12-31")
      .set("Authorization", `Bearer ${admin2FAToken}`);
    expect(tooWide.status).toBe(400);
    expect(tooWide.body.code).toBe("DATE_RANGE_EXCEEDED");

    const inverted = await request(app)
      .get("/api/analytics/journey/patterns?startDate=2026-03-10&endDate=2026-03-01")
      .set("Authorization", `Bearer ${admin2FAToken}`);
    expect(inverted.status).toBe(400);
    expect(inverted.body.code).toBe("INVALID_DATE_RANGE");
  });

  test("honors consent opt-out headers on POST /api/analytics/journey/events and strips raw identifiers", async () => {
    const optedOut = await request(app)
      .post("/api/analytics/journey/events")
      .set("Authorization", `Bearer ${studentToken}`)
      .set("x-analytics-consent", "denied")
      .send({ page: "/courses", eventType: "page_visit" });
    expect(optedOut.status).toBe(200);
    expect(optedOut.body.recorded).toBe(false);
    expect(await UserJourneyEvent.countDocuments()).toBe(0);

    expect(sanitizeAnalyticsPage("/users/user@example.com/profile?token=abc#frag")).toBe(
      "/users/:redacted/profile"
    );
  });
});
