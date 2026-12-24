import mongoose from "mongoose";
import certificateService from "../services/certificate.service.js";
import { AUDIT_ACTIONS } from "../models/AuditLog.js";
import { recordAudit } from "../services/audit/auditService.js";
import {
  issueCertificateDownloadToken,
  sanitizeCertificateFilename,
  verifyAndConsumeCertificateDownloadToken,
} from "../utils/certificateDownloadSecurity.js";

const UNIFORM_NOT_FOUND_MSG = "Certificate not found or access denied";

const isAuthorizedActor = (certificate, user, { allowOwner = true } = {}) => {
  if (!user) return false;
  if (user.role === "admin") return true;
  const uid = String(user._id ?? user.id ?? "");
  if (!uid) return false;
  const ownerId = String(certificate.user?._id ?? certificate.user ?? "");
  if (allowOwner && ownerId && ownerId === uid) return true;
  const issuerId = String(
    certificate.course?.createdBy?._id ?? certificate.course?.createdBy ?? "",
  );
  return Boolean(issuerId && issuerId === uid);
};

export const generateCertificateController = async (req, res) => {
  try {
    const courseId = req.params?.id || req.body?.courseId || req.body?.course_id;
    const userId = req.user._id;
    if (!courseId) {
      return res.status(400).json({ success: false, message: "courseId is required" });
    }
    const certificate = await certificateService.generateCertificate({ userId, courseId });
    const verification = certificateService.formatVerificationResponse(certificate);
    return res.status(201).json({
      success: true,
      ...verification,
      data: certificate,
    });
  } catch (error) {
    return res.status(400).json({
      success: false,
      message: error.message || "Unable to generate certificate",
    });
  }
};

export const getCertificateByIdController = async (req, res) => {
  try {
    const certificate = await certificateService.getCertificateById(req.params.id);
    const verification = certificateService.formatVerificationResponse(certificate);
    return res.status(200).json({
      success: true,
      ...verification,
    });
  } catch {
    return res.status(404).json({
      success: false,
      valid: false,
      message: "Certificate not found",
    });
  }
};

export const getUserCertificatesController = async (req, res) => {
  try {
    const requestedUserId = req.params.userId;
    if (requestedUserId && !mongoose.Types.ObjectId.isValid(requestedUserId)) {
      return res.status(404).json({ success: false, message: "Certificates not found" });
    }
    const userId = requestedUserId || req.user._id;
    const isAdmin = req.user.role === "admin";
    if (requestedUserId && requestedUserId !== req.user._id.toString() && !isAdmin) {
      return res.status(403).json({
        success: false,
        message: "You can only view your own certificates",
      });
    }
    const certificates = await certificateService.getUserCertificates(userId);
    return res.status(200).json({
      success: true,
      count: certificates.length,
      data: certificates,
    });
  } catch {
    return res.status(500).json({
      success: false,
      message: "Unable to load certificates",
    });
  }
};

export const downloadCertificateController = async (req, res) => {
  const requestedId = String(req.params.id ?? "").trim();
  const shareToken = req.query?.token || req.headers?.["x-certificate-token"] || null;
  const authMode = shareToken ? "share_token" : req.user ? "session" : "none";

  if (!req.user && !shareToken) {
    recordAudit({
      action: AUDIT_ACTIONS.CERTIFICATE_DOWNLOAD_DENIED,
      actor: null,
      req,
      targetType: "Certificate",
      targetId: requestedId,
      status: "failure",
      metadata: { certificateId: requestedId, authMode, reason: "unauthenticated" },
    });
    return res.status(401).json({
      success: false,
      message: "Authentication or a valid download token is required",
    });
  }

  try {
    const certificate = await certificateService.getCertificateForDownload(requestedId);
    if (!certificate) {
      recordAudit({
        action: AUDIT_ACTIONS.CERTIFICATE_DOWNLOAD_DENIED,
        actor: req.user?._id || null,
        req,
        targetType: "Certificate",
        targetId: requestedId,
        status: "failure",
        metadata: { certificateId: requestedId, authMode, reason: "not_found_or_denied" },
      });
      return res.status(404).json({ success: false, message: UNIFORM_NOT_FOUND_MSG });
    }

    let authorized = false;
    let denialReason = "unauthorized";

    if (req.user && isAuthorizedActor(certificate, req.user)) {
      authorized = true;
    } else if (shareToken) {
      const tokenCheck = verifyAndConsumeCertificateDownloadToken({
        token: String(shareToken),
        expectedCertificateId: certificate.certificateId,
        currentVersion: certificate.version || 1,
        currentShareTokenVersion: certificate.shareTokenVersion || 1,
      });
      authorized = tokenCheck.valid;
      if (!tokenCheck.valid) denialReason = tokenCheck.reason || "invalid_token";
    }

    if (!authorized) {
      recordAudit({
        action: AUDIT_ACTIONS.CERTIFICATE_DOWNLOAD_DENIED,
        actor: req.user?._id || null,
        req,
        targetType: "Certificate",
        targetId: certificate.certificateId,
        status: "failure",
        metadata: {
          certificateId: certificate.certificateId,
          certificateVersion: certificate.version || 1,
          authMode,
          reason: denialReason,
        },
      });
      return res.status(404).json({ success: false, message: UNIFORM_NOT_FOUND_MSG });
    }

    const certStatus = certificate.status || "active";
    if (certStatus !== "active") {
      recordAudit({
        action: AUDIT_ACTIONS.CERTIFICATE_DOWNLOAD_DENIED,
        actor: req.user?._id || null,
        req,
        targetType: "Certificate",
        targetId: certificate.certificateId,
        status: "failure",
        metadata: {
          certificateId: certificate.certificateId,
          certificateVersion: certificate.version || 1,
          authMode,
          certificateStatus: certStatus,
          reason: "certificate_inactive",
        },
      });
      return res.status(410).json({
        success: false,
        message: "This certificate has been revoked or superseded and cannot be downloaded",
      });
    }

    const pdfBuffer = await certificateService.generatePDFBuffer(certificate);
    const safeFilename = sanitizeCertificateFilename(certificate.certificateId);

    recordAudit({
      action: AUDIT_ACTIONS.CERTIFICATE_DOWNLOAD_SUCCESS,
      actor: req.user?._id || null,
      req,
      targetType: "Certificate",
      targetId: certificate.certificateId,
      status: "success",
      metadata: {
        certificateId: certificate.certificateId,
        certificateVersion: certificate.version || 1,
        authMode,
        certificateStatus: certStatus,
      },
    });

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${safeFilename}"`);
    res.setHeader("Content-Length", pdfBuffer.length);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cache-Control", "private, no-store");
    return res.send(pdfBuffer);
  } catch {
    return res.status(500).json({
      success: false,
      message: "Unable to generate certificate PDF at this time",
    });
  }
};

export const createCertificateShareTokenController = async (req, res) => {
  try {
    const certificate = await certificateService.getCertificateForDownload(req.params.id);
    if (!certificate || !isAuthorizedActor(certificate, req.user)) {
      return res.status(404).json({ success: false, message: UNIFORM_NOT_FOUND_MSG });
    }
    if ((certificate.status || "active") !== "active") {
      return res.status(410).json({
        success: false,
        message: "Cannot issue a share token for an inactive certificate",
      });
    }
    const issued = issueCertificateDownloadToken({
      certificateId: certificate.certificateId,
      version: certificate.version || 1,
      shareTokenVersion: certificate.shareTokenVersion || 1,
      issuedBy: req.user._id,
      ttlSeconds: req.body?.ttlSeconds,
      singleUse: req.body?.singleUse !== false,
    });
    recordAudit({
      action: AUDIT_ACTIONS.CERTIFICATE_TOKEN_ISSUED,
      actor: req.user._id,
      req,
      targetType: "Certificate",
      targetId: certificate.certificateId,
      status: "success",
      metadata: {
        certificateId: certificate.certificateId,
        certificateVersion: certificate.version || 1,
        expiresInSec: issued.expiresInSec,
      },
    });
    return res.status(201).json({
      success: true,
      downloadUrl: `/api/certificates/${certificate.certificateId}/download?token=${encodeURIComponent(issued.token)}`,
      ...issued,
    });
  } catch {
    return res.status(500).json({ success: false, message: "Unable to issue download token" });
  }
};

export const revokeCertificateShareTokensController = async (req, res) => {
  try {
    const cert = await certificateService.getCertificateForDownload(req.params.id);
    if (!cert || !isAuthorizedActor(cert, req.user)) {
      return res.status(404).json({ success: false, message: UNIFORM_NOT_FOUND_MSG });
    }
    const updated = await certificateService.rotateShareTokens(cert.certificateId);
    return res.status(200).json({
      success: true,
      shareTokenVersion: updated?.shareTokenVersion || 2,
    });
  } catch {
    return res.status(500).json({ success: false, message: "Unable to revoke share tokens" });
  }
};

export const revokeCertificateController = async (req, res) => {
  try {
    const cert = await certificateService.getCertificateForDownload(req.params.id);
    if (!cert || !isAuthorizedActor(cert, req.user, { allowOwner: false })) {
      return res.status(403).json({
        success: false,
        message: "Only the course issuer or an administrator can revoke a certificate",
      });
    }
    const revoked = await certificateService.revokeCertificate(cert.certificateId, {
      reason: req.body?.reason,
    });
    recordAudit({
      action: AUDIT_ACTIONS.CERTIFICATE_REVOKED,
      actor: req.user._id,
      req,
      targetType: "Certificate",
      targetId: cert.certificateId,
      status: "success",
      metadata: {
        certificateId: cert.certificateId,
        certificateVersion: revoked?.version || 2,
        certificateStatus: "revoked",
        reason: String(req.body?.reason || "revoked_by_authority").slice(0, 120),
      },
    });
    return res.status(200).json({
      success: true,
      status: "revoked",
      version: revoked?.version || 2,
    });
  } catch {
    return res.status(500).json({ success: false, message: "Unable to revoke certificate" });
  }
};
