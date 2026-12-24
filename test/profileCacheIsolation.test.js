import { jest } from "@jest/globals";

// Shared in-memory fake Redis store
const redisStore = new Map();
const fakeRedis = {
  get: jest.fn(async (k) => (redisStore.has(k) ? redisStore.get(k) : null)),
  setEx: jest.fn(async (k, _ttl, v) => {
    redisStore.set(k, v);
  }),
  del: jest.fn(async (keys) => {
    for (const k of [].concat(keys)) redisStore.delete(k);
  }),
  keys: jest.fn(async (pattern) => {
    const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
    const re = new RegExp(`^${escaped}$`);
    return [...redisStore.keys()].filter((k) => re.test(k));
  }),
};

const User = {
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findOne: jest.fn(),
  updateOne: jest.fn(),
};
const getUserBadges = jest.fn();
const createPrivacyRequest = jest.fn();
const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };

jest.unstable_mockModule("../src/config/redis.js", () => ({
  getRedisClient: () => fakeRedis,
  isRedisReady: () => true,
}));
jest.unstable_mockModule("../src/config/logger.js", () => ({ default: logger }));
jest.unstable_mockModule("../src/models/User.js", () => ({ default: User }));
jest.unstable_mockModule("../src/models/Course.js", () => ({ default: {} }));
jest.unstable_mockModule("../src/models/Book.js", () => ({ default: {} }));
jest.unstable_mockModule("../src/models/CourseProgress.js", () => ({ default: {} }));
jest.unstable_mockModule("../src/utils/cloudinary.js", () => ({
  default: { uploader: { upload_stream: jest.fn() } },
}));
jest.unstable_mockModule("../src/utils/fileValidation.js", () => ({
  validateMagicBytes: jest.fn(),
}));
jest.unstable_mockModule("../src/security/uploadScanner.js", () => ({
  scanUpload: jest.fn(),
}));
jest.unstable_mockModule("../src/controllers/notificationController.js", () => ({
  createFollowNotification: jest.fn(() => Promise.resolve()),
  createUnfollowNotification: jest.fn(() => Promise.resolve()),
}));
jest.unstable_mockModule("../src/services/privacyWorkflowService.js", () => ({
  createPrivacyRequest,
}));
jest.unstable_mockModule("../src/services/badge.service.js", () => ({
  default: { getUserBadges },
}));

const { cacheMiddleware, smartCache } = await import("../src/middlewares/cache.js");
const {
  resolveUserProfileVariant,
  toAdminUserDto,
  toPublicUserDto,
  toSelfUserDto,
  USER_PROFILE_CACHE_NAMESPACES,
} = await import("../src/utils/userProfileDto.js");
const {
  invalidateUserAccountStateCache,
  invalidateUserBadgeCache,
  invalidateUserProfileCache,
  invalidateUserRelationshipCache,
} = await import("../src/utils/userCacheInvalidation.js");
const { getUser, updateUser, followUser, unfollowUser, deleteUser } = await import(
  "../src/controllers/userController.js"
);

const FULL_SUBJECT_RECORD = {
  _id: "subject-1",
  name: "Amina",
  email: "amina.private@example.com",
  password: "$2b$10$secretHashValue",
  googleId: "google-oauth-id-999",
  avatar: "https://cdn.example/amina.png",
  bio: "Arabic & Qur'an student",
  role: "student",
  interests: ["tafsir"],
  country: "NG",
  language: "en",
  verifiedEducator: false,
  isActive: true,
  isVerified: true,
  failedLoginAttempts: 2,
  lockUntil: "2026-12-30T00:00:00.000Z",
  resetTokenHash: "deadbeef",
  twoFactor: {
    enabled: true,
    secret: "JBSWY3DPEHPK3PXP",
    pendingSecret: "PENDINGSECRET",
    recoveryCodes: ["code-1", "code-2"],
    enrolledAt: "2026-01-10T00:00:00.000Z",
  },
  stellarWallet: { publicKey: "G" + "A".repeat(55), network: "testnet" },
  purchasedBooks: [{ bookId: "book-1" }],
  bookmarkedCourses: ["course-9"],
  followers: ["viewer-2"],
  following: [],
};

const mockFindById = (record) => {
  const query = {
    lean: jest.fn().mockReturnThis(),
    select: jest.fn((spec) => {
      query._selected = spec;
      return query;
    }),
    then: (resolve, reject) => {
      if (!record) return Promise.resolve(null).then(resolve, reject);
      return Promise.resolve({ ...record }).then(resolve, reject);
    },
  };
  User.findById.mockReturnValue(query);
  return query;
};

const runProfilePipeline = async ({ id = "subject-1", user = null, authHeader = null } = {}) => {
  const mw = cacheMiddleware(600, null, {
    allowAuthenticated: true,
    variantPolicy: "variant-resolver",
    variantResolver: (req) => resolveUserProfileVariant(req, req.params.id),
  });
  const headers = {};
  const req = {
    method: "GET",
    originalUrl: `/api/users/${id}`,
    path: `/${id}`,
    params: { id },
    query: {},
    user,
    headers: authHeader ? { authorization: authHeader } : {},
  };
  const res = {
    statusCode: 200,
    body: null,
    headers,
    setHeader(k, v) {
      headers[k.toLowerCase()] = v;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
  let nextCalled = false;
  await mw(req, res, () => {
    nextCalled = true;
  });
  if (nextCalled) {
    await getUser(req, res);
  }
  await new Promise((r) => setImmediate(r));
  return { res, hitController: nextCalled };
};

beforeEach(() => {
  redisStore.clear();
  jest.clearAllMocks();
  getUserBadges.mockResolvedValue([{ slug: "first-course" }]);
});

describe("PROD-AUDIT BE-075: authorization-variant profile cache isolation", () => {
  it("prevents self request from priming public cache or leaking private fields to another user, admin, or anonymous viewer", async () => {
    mockFindById(FULL_SUBJECT_RECORD);

    // 1. Prime as SELF: returns self DTO, sets private no-store, writes nothing to public cache
    const selfCall = await runProfilePipeline({
      user: { _id: "subject-1", role: "student" },
      authHeader: "Bearer self-token",
    });
    expect(selfCall.res.statusCode).toBe(200);
    expect(selfCall.res.headers["cache-control"]).toBe("private, no-store");
    expect(selfCall.res.body.user.email).toBe("amina.private@example.com");
    expect(selfCall.res.body.user.stellarWallet.publicKey).toBeDefined();
    expect(selfCall.res.body.user.twoFactor).toEqual({
      enabled: true,
      enrolledAt: "2026-01-10T00:00:00.000Z",
    });
    expect(selfCall.res.body.user.password).toBeUndefined();
    expect(selfCall.res.body.user.resetTokenHash).toBeUndefined();
    expect(selfCall.res.body.user.failedLoginAttempts).toBeUndefined();
    expect(redisStore.size).toBe(0);

    // 2. Request as ANOTHER USER: misses public cache, stores ONLY toPublicUserDto in user:profile:public:subject-1
    const otherCall = await runProfilePipeline({
      user: { _id: "viewer-2", role: "student" },
      authHeader: "Bearer viewer2-token",
    });
    expect(otherCall.hitController).toBe(true);
    expect(otherCall.res.headers["cache-control"]).toBe("private, max-age=600");
    expect(otherCall.res.headers["vary"]).toBe("Authorization, Cookie");
    expect(otherCall.res.body.user.name).toBe("Amina");
    expect(otherCall.res.body.user.email).toBeUndefined();
    expect(otherCall.res.body.user.stellarWallet).toBeUndefined();
    expect(otherCall.res.body.user.purchasedBooks).toBeUndefined();
    expect(otherCall.res.body.user.twoFactor).toBeUndefined();
    expect(otherCall.res.body.user.failedLoginAttempts).toBeUndefined();
    expect(otherCall.res.body.user.lockUntil).toBeUndefined();
    expect(redisStore.has(`${USER_PROFILE_CACHE_NAMESPACES.PUBLIC}subject-1`)).toBe(true);
    expect(redisStore.has("user:subject-1")).toBe(false);

    // 3. Request as ADMIN while public cache is hot: bypasses public cache, returns toAdminUserDto, keeps public cache pure
    const adminCall = await runProfilePipeline({
      user: { _id: "admin-9", role: "admin" },
      authHeader: "Bearer admin-token",
    });
    expect(adminCall.hitController).toBe(true);
    expect(adminCall.res.headers["cache-control"]).toBe("private, no-store");
    expect(adminCall.res.body.user.email).toBe("amina.private@example.com");
    expect(adminCall.res.body.user.failedLoginAttempts).toBe(2);
    expect(adminCall.res.body.user.lockUntil).toBe("2026-12-30T00:00:00.000Z");
    expect(adminCall.res.body.user.stellarWallet).toBeUndefined();
    expect(adminCall.res.body.user.purchasedBooks).toBeUndefined();
    expect(adminCall.res.body.user.password).toBeUndefined();

    // 4. Request as ANONYMOUS viewer: hits user:profile:public:subject-1 with zero DB call and zero private fields
    const anonCall = await runProfilePipeline({ user: null, authHeader: null });
    expect(anonCall.hitController).toBe(false);
    expect(anonCall.res.headers["cache-control"]).toBe("public, max-age=600");
    expect(anonCall.res.body.user.email).toBeUndefined();
    expect(anonCall.res.body.user.name).toBe("Amina");
  });

  it("enforces explicit DTO mappers (toPublicUserDto, toSelfUserDto, toAdminUserDto) over raw Mongoose docs", () => {
    const mongooseLikeDoc = {
      toObject: () => ({ ...FULL_SUBJECT_RECORD, __v: 4, internalNote: "do-not-expose" }),
    };
    const pub = toPublicUserDto(mongooseLikeDoc, [{ slug: "b1" }]);
    const self = toSelfUserDto(mongooseLikeDoc, [{ slug: "b1" }]);
    const admin = toAdminUserDto(mongooseLikeDoc, [{ slug: "b1" }]);

    expect(pub.email).toBeUndefined();
    expect(pub.internalNote).toBeUndefined();
    expect(pub.__v).toBeUndefined();
    expect(self.email).toBe("amina.private@example.com");
    expect(self.twoFactor).toEqual({ enabled: true, enrolledAt: "2026-01-10T00:00:00.000Z" });
    expect(self.internalNote).toBeUndefined();
    expect(admin.failedLoginAttempts).toBe(2);
    expect(admin.stellarWallet).toBeUndefined();
    expect(admin.twoFactor).toEqual({ enabled: true });
  });

  it("invalidates profile cache across profile edits, badge awards, relationship mutations, and account-state changes", async () => {
    mockFindById(FULL_SUBJECT_RECORD);
    const seedKeys = (uid = "subject-1") => {
      redisStore.set(`${USER_PROFILE_CACHE_NAMESPACES.PUBLIC}${uid}`, '{"cached":true}');
      redisStore.set(`user:${uid}:followers:1:20`, '{"followers":[]}');
      redisStore.set(`user:${uid}:stats`, '{"stats":1}');
    };

    // 1) Profile update invalidation
    seedKeys();
    User.findByIdAndUpdate.mockResolvedValue({ ...FULL_SUBJECT_RECORD, name: "Amina Updated" });
    const resUpd = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    await updateUser(
      { user: { _id: "subject-1", role: "student" }, params: { id: "subject-1" }, body: { name: "Amina Updated" } },
      resUpd,
    );
    expect(redisStore.has(`${USER_PROFILE_CACHE_NAMESPACES.PUBLIC}subject-1`)).toBe(false);
    expect(redisStore.has("user:subject-1:stats")).toBe(false);

    // 2) Badge award invalidation
    seedKeys();
    await invalidateUserBadgeCache("subject-1");
    expect(redisStore.has(`${USER_PROFILE_CACHE_NAMESPACES.PUBLIC}subject-1`)).toBe(false);

    // 3) Relationship follow/unfollow invalidates BOTH actor and target
    seedKeys("actor-1");
    seedKeys("subject-1");
    User.findOne.mockResolvedValue({ _id: "subject-1", isActive: true });
    User.updateOne.mockResolvedValue({ matchedCount: 1, modifiedCount: 1 });
    const resRel = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    await followUser({ user: { _id: "actor-1" }, params: { userId: "subject-1" } }, resRel);
    expect(redisStore.has(`${USER_PROFILE_CACHE_NAMESPACES.PUBLIC}actor-1`)).toBe(false);
    expect(redisStore.has(`${USER_PROFILE_CACHE_NAMESPACES.PUBLIC}subject-1`)).toBe(false);
    expect(redisStore.has("user:subject-1:followers:1:20")).toBe(false);

    seedKeys("actor-1");
    seedKeys("subject-1");
    await unfollowUser({ user: { _id: "actor-1" }, params: { userId: "subject-1" } }, resRel);
    expect(redisStore.has(`${USER_PROFILE_CACHE_NAMESPACES.PUBLIC}actor-1`)).toBe(false);
    expect(redisStore.has(`${USER_PROFILE_CACHE_NAMESPACES.PUBLIC}subject-1`)).toBe(false);

    // 4) Account-state change (deleteUser + moderation helper) invalidation
    seedKeys("subject-1");
    User.findById.mockReturnValue({ select: jest.fn().mockResolvedValue({ _id: "subject-1" }) });
    createPrivacyRequest.mockResolvedValue({ request: { _id: "req-1", status: "queued", progress: 0 } });
    await deleteUser(
      { user: { _id: "admin-1", role: "admin" }, params: { id: "subject-1" }, headers: {} },
      resRel,
    );
    expect(redisStore.has(`${USER_PROFILE_CACHE_NAMESPACES.PUBLIC}subject-1`)).toBe(false);

    seedKeys("subject-1");
    await invalidateUserAccountStateCache("subject-1");
    expect(redisStore.has(`${USER_PROFILE_CACHE_NAMESPACES.PUBLIC}subject-1`)).toBe(false);
    await invalidateUserProfileCache("subject-1");
    await invalidateUserRelationshipCache("actor-1", "subject-1");
  });

  it("enforces security guard rejecting unvaried authenticated caching at config and runtime", async () => {
    expect(() => cacheMiddleware(60, (req) => `user:${req.params.id}`, { allowAuthenticated: true })).toThrow(
      /CACHE_VARIANT_POLICY_REQUIRED/,
    );
    expect(() =>
      cacheMiddleware(60, null, { allowAuthenticated: true, variantPolicy: "viewer-scoped" }),
    ).toThrow(/CACHE_VARIANT_POLICY_INVALID/);
    expect(() => smartCache({ allowAuthenticated: true, includeUser: false })).toThrow(
      /CACHE_VARIANT_POLICY_REQUIRED/,
    );

    // Runtime guard: viewer-scoped keyGenerator that forgets viewer ID must bypass cache
    const misconfigured = cacheMiddleware(60, (req) => `user:${req.params.id}`, {
      allowAuthenticated: true,
      variantPolicy: "viewer-scoped",
    });
    const headers = {};
    const res = {
      statusCode: 200,
      setHeader: (k, v) => { headers[k.toLowerCase()] = v; },
      status() { return this; },
      json(d) { return d; },
    };
    await misconfigured({ method: "GET", params: { id: "u2" }, user: { _id: "u1" }, headers: {} }, res, () => {});
    expect(headers["cache-control"]).toBe("private, no-store");
    expect(redisStore.size).toBe(0);
  });
});
