import express from "express";
import { protect } from "../middlewares/authMiddleware.js";
import { createCertificateDownloadRateLimiter } from "../utils/certificateDownloadSecurity.js";
import {
  createCertificateShareTokenController,
  downloadCertificateController,
  generateCertificateController,
  getCertificateByIdController,
  getUserCertificatesController,
  revokeCertificateController,
  revokeCertificateShareTokensController,
} from "../controllers/certificate.controller.js";

const router = express.Router();

export const certificateDownloadRateLimiter = createCertificateDownloadRateLimiter({
  windowMs: 60_000,
  max: 10,
});

export const optionalCertificateAuth = (req, res, next) => {
  const hasBearer =
    typeof req.headers?.authorization === "string" &&
    req.headers.authorization.startsWith("Bearer ");
  const hasAuthCookie = Boolean(req.cookies?.token || req.cookies?.accessToken);
  if (hasBearer || hasAuthCookie) {
    return protect(req, res, next);
  }
  return next();
};

router.get(
  "/:id/download",
  certificateDownloadRateLimiter,
  optionalCertificateAuth,
  downloadCertificateController,
);
router.post("/:id/share-token", protect, createCertificateShareTokenController);
router.post("/:id/revoke-tokens", protect, revokeCertificateShareTokensController);
router.post("/:id/revoke", protect, revokeCertificateController);
router.get("/user", protect, getUserCertificatesController);
router.get("/user/:userId", protect, getUserCertificatesController);
router.get("/:id", getCertificateByIdController);
router.post("/generate", protect, generateCertificateController);

export default router;
