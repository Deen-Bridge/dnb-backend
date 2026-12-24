import { CACHE_KEYS, deleteCache, deleteCachePattern } from "./cache.js";
import { USER_PROFILE_CACHE_NAMESPACES } from "./userProfileDto.js";
import logger from "../config/logger.js";

const normalizeIds = (ids) =>
  [...new Set([].concat(ids).filter(Boolean).map((id) => String(id).trim()).filter(Boolean))];

/**
 * Invalidate all profile & user-scoped cache namespaces for one or more users.
 * Safe best-effort helper: logs and swallows Redis errors so mutations never fail.
 */
export const invalidateUserProfileCache = async (userIds, reason = "profile_mutation") => {
  const targets = normalizeIds(userIds);
  if (targets.length === 0) return;

  try {
    for (const id of targets) {
      await Promise.all([
        deleteCache(`${USER_PROFILE_CACHE_NAMESPACES.PUBLIC}${id}`),
        deleteCache(`${CACHE_KEYS.USER}${id}`),
        deleteCachePattern(`${USER_PROFILE_CACHE_NAMESPACES.SELF}${id}:*`),
        deleteCachePattern(`${USER_PROFILE_CACHE_NAMESPACES.ADMIN}${id}:*`),
        deleteCachePattern(`${CACHE_KEYS.USER}${id}:*`),
      ]);
    }
    logger.debug(`🗑️  Invalidated profile cache (${reason}) for users: ${targets.join(", ")}`);
  } catch (error) {
    logger.error(`Error invalidating user profile cache (${reason}):`, error);
  }
};

export const invalidateUserBadgeCache = async (userId) =>
  invalidateUserProfileCache(userId, "badge_mutation");

export const invalidateUserRelationshipCache = async (actorUserId, targetUserId) =>
  invalidateUserProfileCache([actorUserId, targetUserId], "relationship_mutation");

export const invalidateUserAccountStateCache = async (userId) =>
  invalidateUserProfileCache(userId, "account_state_mutation");

export default {
  invalidateUserProfileCache,
  invalidateUserBadgeCache,
  invalidateUserRelationshipCache,
  invalidateUserAccountStateCache,
};
