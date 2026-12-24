import { getCache, setCache, CACHE_TTL } from "../utils/cache.js";
import logger from "../config/logger.js";

export const ALLOWED_VARIANT_POLICIES = Object.freeze([
  "viewer-scoped",
  "variant-resolver",
  "public-invariant",
]);

const assertAuthenticatedCachePolicy = ({
  allowAuthenticated,
  variantPolicy,
  keyGenerator,
  variantResolver,
}) => {
  if (!allowAuthenticated) return;
  if (!ALLOWED_VARIANT_POLICIES.includes(variantPolicy)) {
    throw new TypeError(
      "CACHE_VARIANT_POLICY_REQUIRED: allowAuthenticated routes must declare an explicit variantPolicy ('viewer-scoped', 'variant-resolver', or 'public-invariant').",
    );
  }
  if (variantPolicy === "viewer-scoped" && typeof keyGenerator !== "function") {
    throw new TypeError(
      "CACHE_VARIANT_POLICY_INVALID: 'viewer-scoped' variantPolicy requires a keyGenerator incorporating viewer identity.",
    );
  }
  if (variantPolicy === "variant-resolver" && typeof variantResolver !== "function") {
    throw new TypeError(
      "CACHE_VARIANT_POLICY_INVALID: 'variant-resolver' variantPolicy requires a variantResolver(req) function.",
    );
  }
};

const applyPrivateNoStore = (res) => {
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Vary", "Authorization, Cookie");
};

const applyCacheHeaders = (res, ttl, isPublicHttp) => {
  if (isPublicHttp) {
    res.setHeader("Cache-Control", `public, max-age=${ttl}`);
  } else {
    res.setHeader("Cache-Control", `private, max-age=${ttl}`);
    res.setHeader("Vary", "Authorization, Cookie");
  }
};

export const cacheMiddleware = (
  ttl = CACHE_TTL.MEDIUM,
  keyGenerator = null,
  { allowAuthenticated = false, variantPolicy = null, variantResolver = null } = {},
) => {
  assertAuthenticatedCachePolicy({
    allowAuthenticated,
    variantPolicy,
    keyGenerator,
    variantResolver,
  });

  return async (req, res, next) => {
    if (req.method !== "GET") return next();

    const hasAuthContext = Boolean(req.user || req.headers?.authorization);
    if (hasAuthContext && !allowAuthenticated) {
      applyPrivateNoStore(res);
      logger.debug("cache bypass: authenticated response requires an explicit variantPolicy");
      return next();
    }

    try {
      let cacheKey;
      let isPublicHttp = !hasAuthContext;

      if (variantPolicy === "variant-resolver") {
        const resolved = variantResolver(req);
        if (!resolved || !resolved.cacheable || !resolved.cacheKey) {
          applyPrivateNoStore(res);
          return next();
        }
        cacheKey = resolved.cacheKey;
        isPublicHttp = Boolean(resolved.isPublic && !hasAuthContext);
      } else {
        cacheKey = keyGenerator ? keyGenerator(req) : `route:${req.originalUrl}`;
        if (variantPolicy === "viewer-scoped") {
          const viewerId = String(req.user?._id ?? req.user?.id ?? "");
          if (!viewerId || !cacheKey.includes(viewerId)) {
            logger.warn(
              `cache security guard: viewer-scoped key "${cacheKey}" omitted viewer ID; bypassing cache`,
            );
            applyPrivateNoStore(res);
            return next();
          }
          isPublicHttp = false;
        }
      }

      const cachedData = await getCache(cacheKey);
      if (cachedData) {
        applyCacheHeaders(res, ttl, isPublicHttp);
        logger.debug(`✅ Serving from cache: ${cacheKey}`);
        return res.status(200).json(cachedData);
      }

      const originalJson = res.json.bind(res);
      res.json = (data) => {
        if (res.statusCode >= 400 || containsSensitiveData(data)) {
          applyPrivateNoStore(res);
          return originalJson(data);
        }
        applyCacheHeaders(res, ttl, isPublicHttp);
        setCache(cacheKey, data, ttl).catch((err) => {
          logger.error("Error caching response:", err);
        });
        return originalJson(data);
      };

      return next();
    } catch (error) {
      logger.error("Cache middleware error:", error);
      return next();
    }
  };
};

const SENSITIVE_KEYS = new Set([
  "password",
  "token",
  "secret",
  "pendingSecret",
  "recoveryCodes",
  "refreshToken",
  "resetToken",
  "resetTokenHash",
  "authorization",
  "payment",
  "failedLoginAttempts",
  "lockUntil",
]);

export const containsSensitiveData = (value, depth = 0) => {
  if (depth > 4 || value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some((item) => containsSensitiveData(item, depth + 1));
  return Object.entries(value).some(
    ([key, child]) => SENSITIVE_KEYS.has(key) || containsSensitiveData(child, depth + 1),
  );
};

export const invalidateCacheMiddleware = (patterns) => {
  return async (req, res, next) => {
    const originalJson = res.json.bind(res);
    res.json = async (data) => {
      if (res.statusCode >= 200 && res.statusCode < 300) {
        try {
          const { deleteCachePattern } = await import("../utils/cache.js");
          for (const pattern of patterns) {
            await deleteCachePattern(pattern);
            logger.debug(`🗑️  Cache invalidated: ${pattern}`);
          }
        } catch (error) {
          logger.error("Error invalidating cache:", error);
        }
      }
      return originalJson(data);
    };
    next();
  };
};

export const smartCache = (options = {}) => {
  const {
    ttl = CACHE_TTL.MEDIUM,
    prefix = "api",
    includeQuery = true,
    includeUser = false,
    allowAuthenticated = false,
    variantPolicy = includeUser ? "viewer-scoped" : null,
  } = options;

  return cacheMiddleware(
    ttl,
    (req) => {
      let key = `${prefix}:${req.path}`;
      if (includeQuery && Object.keys(req.query).length > 0) {
        key += `:${new URLSearchParams(req.query).toString()}`;
      }
      if (includeUser && req.user) {
        const uid = req.user._id ?? req.user.id;
        key += `:user:${uid}`;
      }
      return key;
    },
    { allowAuthenticated, variantPolicy },
  );
};

export default {
  cacheMiddleware,
  invalidateCacheMiddleware,
  smartCache,
  containsSensitiveData,
  ALLOWED_VARIANT_POLICIES,
};
