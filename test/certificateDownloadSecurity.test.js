import { jest } from "@jest/globals";

const Certificate = {
  findOne: jest.fn(),
  find: jest.fn(),
  create: jest.fn(),
};
const CourseProgress = { findOne: jest.fn() };
const Course = { findById: jest.fn() };
const User = { findById: jest.fn() };
const generateCertificatePDF = jest.fn();
const recordAudit = jest.fn();

jest.unstable_mockModule("../src/models/certificate.model.js", () => ({ default: Certificate }));
jest.unstable_mockModule("../src/models/CourseProgress.js", () => ({ default: CourseProgress }));
jest.unstable_mockModule("../src/models/Course.js", () => ({ default: Course }));
jest.unstable_mockModule("../src/models/User.js", () => ({ default: User }));
jest.unstable_mockModule("../src/templates/certificate.template.js", () => ({
  generateCertificatePDF,
}));
jest.unstable_mockModule("../src/services/audit/auditService.js", () => ({
  recordAudit,
}));

const certificateService = (await import("../src/services/certificate.service.js")).default;
const {
  createCertificateShareTokenController,
  downloadCertificateController,
  getCertificateByIdController,
  revokeCertificateController,
  revokeCertificateShareTokensController,
} = await import("../src/controllers/certificate.controller.js");
const {
  createCertificateDownloadRateLimiter,
  issueCertificateDownloadToken,
  MAX_CERTIFICATE_PDF_BYTES,
  resetCertificateSecurityStateForTests,
  sanitizeCertificateFilename,
  sanitizeCertificatePdfInput,
  verifyAndConsumeCertificateDownloadToken,
} = await import("../src/utils/certificateDownloadSecurity.js");

const makeRes = () => {
  const headers = {};
  return {
    statusCode: 200,
    headers,
    body: null,
    sentBuffer: null,
    setHeader(k, v) {
      headers[k.toLowerCase()] = v;
    },
    status(c) {
      this.statusCode = c;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    send(buf) {
      this.sentBuffer = buf;
      return this;
    },
  };
};

const makeCertRecord = (overrides = {}) => ({
  _id: "507f1f77bcf86cd799439011",
  certificateId: "cert_0123456789abcdef0123456789abcdef",
  user: "owner-1",
  course: { _id: "course-1", createdBy: "issuer-1", title: "Tajweed Mastery" },
  learnerName: "Zayd Ibn Thabit",
  courseTitle: "Tajweed Mastery",
  completionDate: new Date("2026-12-01T00:00:00.000Z"),
  instructorName: "Ustadh Bilal",
  instructorSignature: "DeenBridge Verification",
  verificationUrl: "/api/certificates/cert_0123456789abcdef0123456789abcdef",
  certificateHash: "a".repeat(64),
  stellarTx: "b".repeat(64),
  status: "active",
  version: 1,
  shareTokenVersion: 1,
  save: jest.fn(async function () {
    return this;
  }),
  ...overrides,
});

const mockFindOneChain = (record) => {
  const chain = {
    select: jest.fn().mockReturnThis(),
    populate: jest.fn().mockReturnThis(),
    then: (resolve, reject) => Promise.resolve(record).then(resolve, reject),
  };
  Certificate.findOne.mockReturnValue(chain);
  return chain;
};

beforeEach(() => {
  jest.clearAllMocks();
  resetCertificateSecurityStateForTests();
  generateCertificatePDF.mockResolvedValue(Buffer.from("%PDF-1.4-mock-cert"));
});

describe("PROD-AUDIT BE-101: protected certificate PDF delivery, tokens, revocation, and bounds", () => {
  it("generates 128-bit certificate IDs and uses minimal projection without populating user email or avatar", async () => {
    const id = certificateService.generateCertificateId();
    expect(/^cert_[0-9a-f]{32}$/.test(id)).toBe(true);

    const cert = makeCertRecord();
    const chain = mockFindOneChain(cert);
    const res = makeRes();

    await downloadCertificateController(
      { params: { id: cert.certificateId }, user: { _id: "owner-1", role: "student" }, query: {}, headers: {} },
      res,
    );

    expect(res.statusCode).toBe(200);
    expect(chain.select).toHaveBeenCalledWith(expect.stringContaining("certificateId user course"));
    expect(chain.populate).toHaveBeenCalledWith("course", "createdBy");
    expect(chain.populate).not.toHaveBeenCalledWith("user", expect.stringContaining("email"));
    expect(res.headers["cache-control"]).toBe("private, no-store");
    expect(res.headers["content-disposition"]).toBe(`attachment; filename="${cert.certificateId}.pdf"`);
    expect(recordAudit).toHaveBeenCalled();
  });

  it("resists identifier enumeration across unauthenticated, non-owner, and non-existent probes while allowing issuer and admin", async () => {
    const cert = makeCertRecord();

    // Unauthenticated without token -> 401
    const unauthRes = makeRes();
    await downloadCertificateController({ params: { id: cert.certificateId }, query: {}, headers: {} }, unauthRes);
    expect(unauthRes.statusCode).toBe(401);

    // Non-owner probe on existing certificate vs non-existent certificate -> identical 404 body
    mockFindOneChain(cert);
    const nonOwnerRes = makeRes();
    await downloadCertificateController(
      { params: { id: cert.certificateId }, user: { _id: "stranger-9", role: "student" }, query: {}, headers: {} },
      nonOwnerRes,
    );

    mockFindOneChain(null);
    const missingRes = makeRes();
    await downloadCertificateController(
      { params: { id: "cert_missing" }, user: { _id: "stranger-9", role: "student" }, query: {}, headers: {} },
      missingRes,
    );

    expect(nonOwnerRes.statusCode).toBe(404);
    expect(missingRes.statusCode).toBe(404);
    expect(nonOwnerRes.body).toEqual(missingRes.body);

    // Course issuer & admin succeed, and second download serves from versioned LRU cache without re-rendering
    mockFindOneChain(cert);
    const issuerRes = makeRes();
    await downloadCertificateController(
      { params: { id: cert.certificateId }, user: { _id: "issuer-1", role: "mentor" }, query: {}, headers: {} },
      issuerRes,
    );
    expect(issuerRes.statusCode).toBe(200);

    mockFindOneChain(cert);
    const adminRes = makeRes();
    await downloadCertificateController(
      { params: { id: cert.certificateId }, user: { _id: "admin-1", role: "admin" }, query: {}, headers: {} },
      adminRes,
    );
    expect(adminRes.statusCode).toBe(200);
    expect(generateCertificatePDF.mock.calls).toHaveLength(1);
  });

  it("enforces short-lived single-use share tokens, blocks token replay/expiry/tampering, and supports instant token rotation", async () => {
    const cert = makeCertRecord();
    mockFindOneChain(cert);

    const tokenRes = makeRes();
    await createCertificateShareTokenController(
      { params: { id: cert.certificateId }, user: { _id: "owner-1", role: "student" }, body: { ttlSeconds: 120 } },
      tokenRes,
    );
    expect(tokenRes.statusCode).toBe(201);
    const { token } = tokenRes.body;

    // First download with token succeeds without session
    mockFindOneChain(cert);
    const dl1 = makeRes();
    await downloadCertificateController({ params: { id: cert.certificateId }, query: { token }, headers: {} }, dl1);
    expect(dl1.statusCode).toBe(200);

    // Immediate replay of single-use token is rejected with uniform 404
    mockFindOneChain(cert);
    const dlReplay = makeRes();
    await downloadCertificateController({ params: { id: cert.certificateId }, query: { token }, headers: {} }, dlReplay);
    expect(dlReplay.statusCode).toBe(404);

    // Expired token and tampered signature fail
    const expired = issueCertificateDownloadToken({
      certificateId: cert.certificateId,
      nowMs: Date.now() - 500_000,
      ttlSeconds: 60,
    });
    expect(
      verifyAndConsumeCertificateDownloadToken({
        token: expired.token,
        expectedCertificateId: cert.certificateId,
      }).reason,
    ).toBe("token_expired");
    expect(
      verifyAndConsumeCertificateDownloadToken({
        token: `${expired.token}tamper`,
        expectedCertificateId: cert.certificateId,
      }).reason,
    ).toBe("invalid_signature");

    // Token rotation invalidates unconsumed tokens
    const freshToken = issueCertificateDownloadToken({
      certificateId: cert.certificateId,
      shareTokenVersion: 1,
    });
    mockFindOneChain(cert);
    Certificate.findOne.mockReturnValue(mockFindOneChain(cert));
    const rotRes = makeRes();
    await revokeCertificateShareTokensController(
      { params: { id: cert.certificateId }, user: { _id: "owner-1", role: "student" } },
      rotRes,
    );
    expect(rotRes.statusCode).toBe(200);
    expect(cert.shareTokenVersion).toBe(2);

    const dlRotated = makeRes();
    await downloadCertificateController(
      { params: { id: cert.certificateId }, query: { token: freshToken.token }, headers: {} },
      dlRotated,
    );
    expect(dlRotated.statusCode).toBe(404);
  });

  it("blocks revoked certificates on download (410) and verification (valid: false), enforces rate limits, and sanitizes PDF fields & filenames", async () => {
    const cert = makeCertRecord();
    mockFindOneChain(cert);

    // Owner cannot self-revoke (403); issuer/admin can revoke
    const ownerRevoke = makeRes();
    await revokeCertificateController(
      { params: { id: cert.certificateId }, user: { _id: "owner-1", role: "student" }, body: {} },
      ownerRevoke,
    );
    expect(ownerRevoke.statusCode).toBe(403);

    const issuerRevoke = makeRes();
    await revokeCertificateController(
      { params: { id: cert.certificateId }, user: { _id: "issuer-1", role: "mentor" }, body: { reason: "reissued" } },
      issuerRevoke,
    );
    expect(issuerRevoke.statusCode).toBe(200);
    expect(cert.status).toBe("revoked");

    const verifyRes = makeRes();
    await getCertificateByIdController({ params: { id: cert.certificateId } }, verifyRes);
    expect(verifyRes.body.valid).toBe(false);
    expect(verifyRes.body.status).toBe("revoked");

    const dlRevoked = makeRes();
    await downloadCertificateController(
      { params: { id: cert.certificateId }, user: { _id: "owner-1", role: "student" }, query: {}, headers: {} },
      dlRevoked,
    );
    expect(dlRevoked.statusCode).toBe(410);

    // Rate limiter blocks burst > max with 429 + Retry-After
    const limiter = createCertificateDownloadRateLimiter({ windowMs: 60_000, max: 2 });
    const req = { user: { _id: "u-rate" }, headers: {} };
    let allowed = 0;
    limiter(req, makeRes(), () => { allowed += 1; });
    limiter(req, makeRes(), () => { allowed += 1; });
    const blockedRes = makeRes();
    limiter(req, blockedRes, () => { allowed += 1; });
    expect(allowed).toBe(2);
    expect(blockedRes.statusCode).toBe(429);
    expect(blockedRes.headers["retry-after"]).toBeDefined();

    // Filename header-injection sanitization, email redaction, and 512KB size bound
    expect(sanitizeCertificateFilename('cert_123"\r\nX-Evil:1/../etc')).toBe("cert_123X-Evil1etc.pdf");
    const sanitized = sanitizeCertificatePdfInput({
      ...makeCertRecord(),
      learnerName: "Zayd\r\n zayd@secret.org",
    });
    expect(sanitized.learnerName).toBe("Zayd [redacted]");

    const activeCert = makeCertRecord({ certificateId: "cert_oversized", version: 9 });
    mockFindOneChain(activeCert);
    generateCertificatePDF.mockResolvedValueOnce(Buffer.alloc(MAX_CERTIFICATE_PDF_BYTES + 1));
    const oversizedRes = makeRes();
    await downloadCertificateController(
      { params: { id: "cert_oversized" }, user: { _id: "owner-1", role: "student" }, query: {}, headers: {} },
      oversizedRes,
    );
    expect(oversizedRes.statusCode).toBe(500);
  });
});
