import crypto from "node:crypto";

export const DEFAULT_SHARE_TOKEN_TTL_SEC = 300;
export const MAX_SHARE_TOKEN_TTL_SEC = 900;
export const MAX_CERTIFICATE_PDF_BYTES = 512 * 1024;
const MAX_PDF_CACHE_ENTRIES = 64;

const consumedTokenNonces = new Map();
const pdfBufferCache = new Map();

const resolveSigningSecret = () => {
  const explicit = process.env.CERTIFICATE_TOKEN_SECRET || process.env.JWT_SECRET;
  if (explicit && explicit.trim().length >= 16) return explicit.trim();
  if (process.env.NODE_ENV === "production") {
    throw new Error("CERTIFICATE_TOKEN_SECRET is not configured");
  }
  return "dev-only-certificate-download-secret-key";
};

const pruneExpiredNonces = (nowMs = Date.now()) => {
  for (const [jti, expMs] of consumedTokenNonces.entries()) {
    if (expMs <= nowMs) consumedTokenNonces.delete(jti);
  }
};

export const issueCertificateDownloadToken = ({
  certificateId,
  version = 1,
  shareTokenVersion = 1,
  issuedBy,
  ttlSeconds = DEFAULT_SHARE_TOKEN_TTL_SEC,
  singleUse = true,
  nowMs = Date.now(),
}) => {
  if (!certificateId) throw new Error("certificateId is required");
  const clampedTtl = Math.min(
    Math.max(parseInt(ttlSeconds, 10) || DEFAULT_SHARE_TOKEN_TTL_SEC, 30),
    MAX_SHARE_TOKEN_TTL_SEC,
  );
  const expMs = nowMs + clampedTtl * 1000;
  const payload = {
    cid: String(certificateId),
    ver: Number(version) || 1,
    stv: Number(shareTokenVersion) || 1,
    by: issuedBy ? String(issuedBy) : "owner",
    su: Boolean(singleUse),
    jti: crypto.randomBytes(12).toString("hex"),
    exp: expMs,
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const mac = crypto
    .createHmac("sha256", resolveSigningSecret())
    .update(encoded)
    .digest("base64url");
  return {
    token: `${encoded}.${mac}`,
    expiresAt: new Date(expMs).toISOString(),
    expiresInSec: clampedTtl,
  };
};

export const verifyAndConsumeCertificateDownloadToken = ({
  token,
  expectedCertificateId,
  currentVersion = 1,
  currentShareTokenVersion = 1,
  nowMs = Date.now(),
}) => {
  if (!token || typeof token !== "string") {
    return { valid: false, reason: "missing_token" };
  }
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { valid: false, reason: "malformed_token" };
  }
  const [encoded, providedMac] = parts;
  const expectedMac = crypto
    .createHmac("sha256", resolveSigningSecret())
    .update(encoded)
    .digest("base64url");

  const bufA = Buffer.from(providedMac);
  const bufB = Buffer.from(expectedMac);
  if (bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) {
    return { valid: false, reason: "invalid_signature" };
  }

  let payload;
  try {
    payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    return { valid: false, reason: "malformed_payload" };
  }

  if (!payload || payload.cid !== String(expectedCertificateId)) {
    return { valid: false, reason: "certificate_mismatch" };
  }
  if (typeof payload.exp !== "number" || payload.exp <= nowMs) {
    return { valid: false, reason: "token_expired" };
  }
  if (payload.ver !== (Number(currentVersion) || 1)) {
    return { valid: false, reason: "version_superseded" };
  }
  if (payload.stv !== (Number(currentShareTokenVersion) || 1)) {
    return { valid: false, reason: "token_revoked" };
  }

  pruneExpiredNonces(nowMs);
  if (payload.su) {
    if (!payload.jti || consumedTokenNonces.has(payload.jti)) {
      return { valid: false, reason: "token_replayed" };
    }
    consumedTokenNonces.set(payload.jti, payload.exp);
  }

  return { valid: true, issuedBy: payload.by, jti: payload.jti };
};

const cleanSingleLine = (val, fallback, maxLen = 120) => {
  const s = String(val ?? "")
    .replace(/[\r\n\t\x00-\x1F\x7F]+/g, " ")
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[redacted]")
    .replace(/\s+/g, " ")
    .trim();
  return (s || fallback).slice(0, maxLen);
};

export const sanitizeCertificateFilename = (certificateId) => {
  const safeStem = String(certificateId ?? "certificate")
    .replace(/[^A-Za-z0-9_-]/g, "")
    .slice(0, 64);
  return `${safeStem || "certificate"}.pdf`;
};

export const sanitizeCertificatePdfInput = (certificate) => ({
  learnerName: cleanSingleLine(certificate.learnerName, "Learner", 80),
  courseTitle: cleanSingleLine(certificate.courseTitle, "Course", 120),
  completionDate: certificate.completionDate,
  certificateId: cleanSingleLine(certificate.certificateId, "cert", 64),
  instructorName: cleanSingleLine(certificate.instructorName, "DeenBridge Instructor", 80),
  instructorSignature: cleanSingleLine(
    certificate.instructorSignature,
    "DeenBridge Verification",
    80,
  ),
  verificationUrl: cleanSingleLine(
    certificate.verificationUrl,
    `/api/certificates/${certificate.certificateId}`,
    160,
  ),
  certificateHash: cleanSingleLine(certificate.certificateHash, "", 64),
  stellarTx: certificate.stellarTx ? cleanSingleLine(certificate.stellarTx, "", 64) : null,
});

export const getCachedCertificatePdf = (certificateId, version = 1) =>
  pdfBufferCache.get(`${certificateId}:v${version}`) || null;

export const setCachedCertificatePdf = (certificateId, version = 1, buffer) => {
  if (!Buffer.isBuffer(buffer) || buffer.length > MAX_CERTIFICATE_PDF_BYTES) return;
  const key = `${certificateId}:v${version}`;
  if (pdfBufferCache.size >= MAX_PDF_CACHE_ENTRIES) {
    const oldestKey = pdfBufferCache.keys().next().value;
    if (oldestKey) pdfBufferCache.delete(oldestKey);
  }
  pdfBufferCache.set(key, buffer);
};

export const invalidateCachedCertificatePdf = (certificateId) => {
  for (const key of [...pdfBufferCache.keys()]) {
    if (key.startsWith(`${certificateId}:`)) pdfBufferCache.delete(key);
  }
};

export const createCertificateDownloadRateLimiter = ({ windowMs = 60_000, max = 10 } = {}) => {
  const buckets = new Map();
  return (req, res, next) => {
    const now = Date.now();
    const actorKey = String(req.user?._id || req.ip || req.headers?.["x-forwarded-for"] || "anon");
    const timestamps = (buckets.get(actorKey) || []).filter((ts) => now - ts < windowMs);
    if (timestamps.length >= max) {
      const retryAfterSec = Math.max(1, Math.ceil((windowMs - (now - timestamps[0])) / 1000));
      res.setHeader("Retry-After", String(retryAfterSec));
      return res.status(429).json({
        success: false,
        message: "Too many certificate download requests. Please retry shortly.",
      });
    }
    timestamps.push(now);
    buckets.set(actorKey, timestamps);
    return next();
  };
};

export const resetCertificateSecurityStateForTests = () => {
  consumedTokenNonces.clear();
  pdfBufferCache.clear();
};
