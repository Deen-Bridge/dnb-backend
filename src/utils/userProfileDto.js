/**
 * Explicit authorization-variant DTO mappers and cache namespace resolver
 * for user profile endpoints (PROD-AUDIT BE-075 / Issue #675).
 *
 * Ensures raw Mongoose documents are never serialized directly into responses
 * or shared cache keys across `public`, `self`, and `admin` viewer contexts.
 */

export const USER_PROFILE_CACHE_NAMESPACES = Object.freeze({
  PUBLIC: "user:profile:public:",
  SELF: "user:profile:self:",
  ADMIN: "user:profile:admin:",
});

export const PUBLIC_PROFILE_FIELDS = Object.freeze([
  "_id",
  "name",
  "avatar",
  "bio",
  "role",
  "interests",
  "gender",
  "age",
  "country",
  "language",
  "verifiedEducator",
]);

export const SELF_PROFILE_EXTRA_FIELDS = Object.freeze([
  "email",
  "isActive",
  "isVerified",
  "following",
  "followers",
  "purchasedBooks",
  "purchasedCourses",
  "bookmarkedBooks",
  "bookmarkedCourses",
  "stellarWallet",
  "stat",
  "lastLogin",
  "createdAt",
  "updatedAt",
]);

export const ADMIN_PROFILE_EXTRA_FIELDS = Object.freeze([
  "email",
  "isActive",
  "isVerified",
  "failedLoginAttempts",
  "lockUntil",
  "lastLogin",
  "following",
  "followers",
  "stat",
  "createdAt",
  "updatedAt",
]);

const toPlainUser = (rawUser) => {
  if (!rawUser || typeof rawUser !== "object") return {};
  return typeof rawUser.toObject === "function" ? rawUser.toObject() : rawUser;
};

const pickDefinedFields = (source, fields) => {
  const dto = {};
  for (const field of fields) {
    if (Object.prototype.hasOwnProperty.call(source, field) && source[field] !== undefined) {
      dto[field] = source[field];
    }
  }
  return dto;
};

const sanitizeTwoFactorSummary = (twoFactor, includeEnrolledAt = true) => {
  if (!twoFactor || typeof twoFactor !== "object") return undefined;
  const summary = { enabled: Boolean(twoFactor.enabled) };
  if (includeEnrolledAt && twoFactor.enrolledAt !== undefined) {
    summary.enrolledAt = twoFactor.enrolledAt;
  }
  return summary;
};

export const toPublicUserDto = (rawUser, badges) => {
  const src = toPlainUser(rawUser);
  const dto = pickDefinedFields(src, PUBLIC_PROFILE_FIELDS);
  if (badges !== undefined) {
    dto.badges = Array.isArray(badges) ? badges : [];
  }
  return dto;
};

export const toSelfUserDto = (rawUser, badges) => {
  const src = toPlainUser(rawUser);
  const dto = {
    ...toPublicUserDto(src, badges),
    ...pickDefinedFields(src, SELF_PROFILE_EXTRA_FIELDS),
  };
  const safeTwoFactor = sanitizeTwoFactorSummary(src.twoFactor, true);
  if (safeTwoFactor !== undefined) dto.twoFactor = safeTwoFactor;
  else delete dto.twoFactor;
  return dto;
};

export const toAdminUserDto = (rawUser, badges) => {
  const src = toPlainUser(rawUser);
  const dto = {
    ...toPublicUserDto(src, badges),
    ...pickDefinedFields(src, ADMIN_PROFILE_EXTRA_FIELDS),
  };
  const safeTwoFactor = sanitizeTwoFactorSummary(src.twoFactor, false);
  if (safeTwoFactor !== undefined) dto.twoFactor = safeTwoFactor;
  return dto;
};

export const resolveUserProfileVariant = (req, subjectId = req?.params?.id) => {
  const targetId = String(subjectId ?? "").trim();
  const rawViewerId = req?.user?._id ?? req?.user?.id ?? null;
  const viewerId = rawViewerId ? String(rawViewerId) : null;
  const viewerRole = req?.user?.role ?? null;

  if (viewerId && viewerId === targetId) {
    return {
      variant: "self",
      viewerId,
      namespace: USER_PROFILE_CACHE_NAMESPACES.SELF,
      cacheKey: `${USER_PROFILE_CACHE_NAMESPACES.SELF}${targetId}:viewer:${viewerId}`,
      cacheable: false,
      isPublic: false,
    };
  }
  if (viewerRole === "admin") {
    return {
      variant: "admin",
      viewerId,
      namespace: USER_PROFILE_CACHE_NAMESPACES.ADMIN,
      cacheKey: `${USER_PROFILE_CACHE_NAMESPACES.ADMIN}${targetId}:role:admin`,
      cacheable: false,
      isPublic: false,
    };
  }
  return {
    variant: "public",
    viewerId,
    namespace: USER_PROFILE_CACHE_NAMESPACES.PUBLIC,
    cacheKey: `${USER_PROFILE_CACHE_NAMESPACES.PUBLIC}${targetId}`,
    cacheable: Boolean(targetId),
    isPublic: !viewerId,
  };
};
