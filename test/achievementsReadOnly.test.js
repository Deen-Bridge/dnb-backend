import { execFile } from "child_process";
import { promisify } from "util";
import express from "express";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import request from "supertest";
import { jest } from "@jest/globals";
import { MongoMemoryServer } from "mongodb-memory-server";

import User from "../src/models/User.js";
import Achievement from "../src/models/achievement.model.js";
import UserAchievement from "../src/models/user-achievement.model.js";
import GamificationProfile from "../src/models/gamification-profile.model.js";
import achievementRoutes from "../src/routes/api/achievements.js";
import {
  AchievementDefinitionError,
  seedAchievements,
  validateAchievementDefinitions,
} from "../src/services/gamification.js";

const execFileAsync = promisify(execFile);
const JWT_SECRET = process.env.JWT_SECRET || "deenbridge-dev-only-secret";

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/achievements", achievementRoutes);
  app.use((thrown, _req, res, _next) => {
    res.status(thrown.statusCode || 500).json({ success: false, message: thrown.message });
  });
  return app;
}

describe("Achievements read-only GET & explicit idempotent seeding (#630)", () => {
  let mongoServer;
  let uri;
  let app;
  let regularUser;
  let adminUserNo2FA;
  let adminUserWith2FA;

  beforeAll(async () => {
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }
    mongoServer = await MongoMemoryServer.create();
    uri = mongoServer.getUri();
    await mongoose.connect(uri);
    await Achievement.syncIndexes();
    app = buildApp();

    regularUser = await User.create({
      name: "Learner User",
      email: "learner.ach630@example.com",
      password: "Password123!",
      role: "student",
      isVerified: true,
    });
    adminUserNo2FA = await User.create({
      name: "Admin No 2FA",
      email: "admin.no2fa.ach630@example.com",
      password: "Password123!",
      role: "admin",
      isVerified: true,
    });
    adminUserWith2FA = await User.create({
      name: "Admin Verified",
      email: "admin.2fa.ach630@example.com",
      password: "Password123!",
      role: "admin",
      isVerified: true,
      twoFactor: { enabled: true },
    });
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
    jest.restoreAllMocks();
    await Promise.all([
      Achievement.deleteMany({}),
      UserAchievement.deleteMany({}),
      GamificationProfile.deleteMany({}),
    ]);
  });

  test("GET /api/achievements performs zero writes and signals 503 ACHIEVEMENTS_NOT_SEEDED when unseeded", async () => {
    const bulkSpy = jest.spyOn(Achievement, "bulkWrite");
    const findOneAndUpdateSpy = jest.spyOn(Achievement, "findOneAndUpdate");
    const updateOneSpy = jest.spyOn(Achievement, "updateOne");
    const createSpy = jest.spyOn(Achievement, "create");

    const res = await request(app).get("/api/achievements");

    expect(res.status).toBe(503);
    expect(res.body.success).toBe(false);
    expect(res.body.code).toBe("ACHIEVEMENTS_NOT_SEEDED");
    expect(bulkSpy).not.toHaveBeenCalled();
    expect(findOneAndUpdateSpy).not.toHaveBeenCalled();
    expect(updateOneSpy).not.toHaveBeenCalled();
    expect(createSpy).not.toHaveBeenCalled();
    expect(await Achievement.countDocuments()).toBe(0);
  });

  test("GET /api/achievements is strictly read-only and cacheable once seeded", async () => {
    await seedAchievements();

    const bulkSpy = jest.spyOn(Achievement, "bulkWrite");
    const findOneAndUpdateSpy = jest.spyOn(Achievement, "findOneAndUpdate");
    const updateOneSpy = jest.spyOn(Achievement, "updateOne");

    const res = await request(app).get("/api/achievements");

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toHaveLength(5);
    expect(res.headers["cache-control"]).toContain("public");
    expect(bulkSpy).not.toHaveBeenCalled();
    expect(findOneAndUpdateSpy).not.toHaveBeenCalled();
    expect(updateOneSpy).not.toHaveBeenCalled();
  });

  test("GET /api/achievements/me and GET /api/achievements/user/:userId perform zero writes", async () => {
    await seedAchievements();
    const token = jwt.sign({ userId: regularUser._id }, JWT_SECRET);

    const achWriteSpy = jest.spyOn(Achievement, "bulkWrite");
    const profileWriteSpy = jest.spyOn(GamificationProfile, "findOneAndUpdate");
    const userAchWriteSpy = jest.spyOn(UserAchievement, "findOneAndUpdate");

    const meRes = await request(app)
      .get("/api/achievements/me")
      .set("Authorization", `Bearer ${token}`);
    expect(meRes.status).toBe(200);
    expect(meRes.body.success).toBe(true);
    expect(meRes.body.data.newlyAwarded).toEqual([]);

    const userRes = await request(app).get(`/api/achievements/user/${regularUser._id}`);
    expect(userRes.status).toBe(200);
    expect(userRes.body.success).toBe(true);

    expect(achWriteSpy).not.toHaveBeenCalled();
    expect(profileWriteSpy).not.toHaveBeenCalled();
    expect(userAchWriteSpy).not.toHaveBeenCalled();
    expect(await GamificationProfile.countDocuments()).toBe(0);
    expect(await UserAchievement.countDocuments()).toBe(0);
  });

  test("seedAchievements is idempotent and safe under concurrent initialization", async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, () => seedAchievements())
    );

    expect(results).toHaveLength(10);
    results.forEach((summary) => {
      expect(summary.seeded).toBe(5);
    });
    expect(await Achievement.countDocuments()).toBe(5);

    // Re-running explicitly remains idempotent with zero duplicates.
    const secondRun = await seedAchievements();
    expect(secondRun.seeded).toBe(5);
    expect(secondRun.upsertedCount).toBe(0);
    expect(await Achievement.countDocuments()).toBe(5);
  });

  test("seedAchievements retries safely on concurrent cross-process E11000 duplicate key error", async () => {
    const originalBulkWrite = Achievement.bulkWrite.bind(Achievement);
    let simulatedRace = false;
    jest.spyOn(Achievement, "bulkWrite").mockImplementation(async (ops, opts) => {
      if (!simulatedRace) {
        simulatedRace = true;
        await originalBulkWrite(ops, opts);
        const dupErr = new Error("E11000 duplicate key error");
        dupErr.code = 11000;
        throw dupErr;
      }
      return originalBulkWrite(ops, opts);
    });

    const summary = await seedAchievements();
    expect(summary.seeded).toBe(5);
    expect(summary.retriedDuplicateKey).toBe(true);
    expect(await Achievement.countDocuments()).toBe(5);
  });

  test("missing or invalid definitions fail with AchievementDefinitionError", async () => {
    expect(() => validateAchievementDefinitions([])).toThrow(AchievementDefinitionError);
    expect(() => validateAchievementDefinitions(null)).toThrow(AchievementDefinitionError);
    expect(() =>
      validateAchievementDefinitions([
        {
          slug: "dup-slug",
          name: "One",
          description: "Desc",
          tier: "bronze",
          criteriaType: "donations",
          threshold: 1,
          xp: 10,
        },
        {
          slug: "dup-slug",
          name: "Two",
          description: "Desc",
          tier: "invalid-tier",
          criteriaType: "unknown",
          threshold: 0,
          xp: -5,
        },
      ])
    ).toThrow(AchievementDefinitionError);

    await expect(seedAchievements([])).rejects.toThrow(AchievementDefinitionError);
    expect(await Achievement.countDocuments()).toBe(0);
  });

  test("POST /api/achievements/seed enforces admin + 2FA authorization", async () => {
    const userToken = jwt.sign({ userId: regularUser._id }, JWT_SECRET);
    const adminNo2FAToken = jwt.sign({ userId: adminUserNo2FA._id }, JWT_SECRET);
    const admin2FAToken = jwt.sign(
      { userId: adminUserWith2FA._id, is2FAVerified: true },
      JWT_SECRET
    );

    const unauth = await request(app).post("/api/achievements/seed");
    expect(unauth.status).toBe(401);

    const nonAdmin = await request(app)
      .post("/api/achievements/seed")
      .set("Authorization", `Bearer ${userToken}`);
    expect(nonAdmin.status).toBe(403);

    const adminWithout2FA = await request(app)
      .post("/api/achievements/seed")
      .set("Authorization", `Bearer ${adminNo2FAToken}`);
    expect(adminWithout2FA.status).toBe(403);

    expect(await Achievement.countDocuments()).toBe(0);

    const authorized = await request(app)
      .post("/api/achievements/seed")
      .set("Authorization", `Bearer ${admin2FAToken}`);
    expect(authorized.status).toBe(200);
    expect(authorized.body.success).toBe(true);
    expect(authorized.body.data.seeded).toBe(5);
    expect(await Achievement.countDocuments()).toBe(5);
  });

  test("explicit CLI seed script seeds idempotently against MongoDB", async () => {
    const first = await execFileAsync(process.execPath, ["src/scripts/seedAchievements.js"], {
      env: { ...process.env, MONGO_URI: uri },
      cwd: process.cwd(),
    });
    expect(first.stdout).toContain("seed_achievements_complete");
    expect(await Achievement.countDocuments()).toBe(5);

    const second = await execFileAsync(process.execPath, ["src/scripts/seedAchievements.js"], {
      env: { ...process.env, MONGO_URI: uri },
      cwd: process.cwd(),
    });
    expect(second.stdout).toContain("seed_achievements_complete");
    expect(await Achievement.countDocuments()).toBe(5);
  }, 30000);
});
