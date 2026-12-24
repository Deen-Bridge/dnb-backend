import crypto from "crypto";
import Certificate from "../models/certificate.model.js";
import CourseProgress from "../models/CourseProgress.js";
import Course from "../models/Course.js";
import User from "../models/User.js";
import { generateCertificatePDF } from "../templates/certificate.template.js";
import {
  getCachedCertificatePdf,
  invalidateCachedCertificatePdf,
  MAX_CERTIFICATE_PDF_BYTES,
  sanitizeCertificatePdfInput,
  setCachedCertificatePdf,
} from "../utils/certificateDownloadSecurity.js";

const buildCertificateFilter = (idOrCertificateId) => {
  const key = String(idOrCertificateId ?? "").trim();
  const isObjectId = /^[0-9a-fA-F]{24}$/.test(key);
  return isObjectId ? { $or: [{ _id: key }, { certificateId: key }] } : { certificateId: key };
};

export class CertificateService {
  generateCertificateId() {
    return `cert_${crypto.randomBytes(16).toString("hex")}`;
  }

  computeCertificateHash(certificateId, userId, courseId, completionDate) {
    const raw = `${certificateId}:${userId}:${courseId}:${new Date(completionDate).toISOString()}`;
    return crypto.createHash("sha256").update(raw).digest("hex");
  }

  async generateCertificate({ userId, courseId }) {
    const existing = await Certificate.findOne({ user: userId, course: courseId })
      .populate("user", "name")
      .populate("course", "title category");
    if (existing) return existing;

    const progress = await CourseProgress.findOne({ user: userId, course: courseId });
    if (!progress || (progress.percentComplete < 100 && !progress.completedAt)) {
      throw new Error("Course has not been completed yet");
    }

    const [user, course] = await Promise.all([
      User.findById(userId).select("name"),
      Course.findById(courseId).select("title createdBy").populate("createdBy", "name"),
    ]);

    if (!user) throw new Error("User not found");
    if (!course) throw new Error("Course not found");

    const certificateId = this.generateCertificateId();
    const completionDate = progress.completedAt || new Date();
    const certificateHash = this.computeCertificateHash(
      certificateId,
      userId,
      courseId,
      completionDate,
    );
    const stellarTx = crypto
      .createHash("sha256")
      .update(`stellar:memo:${certificateHash}`)
      .digest("hex");

    return await Certificate.create({
      certificateId,
      user: userId,
      course: courseId,
      learnerName: user.name,
      courseTitle: course.title,
      completionDate,
      instructorName: course.createdBy?.name || "DeenBridge Instructor",
      instructorSignature: "DeenBridge Verification",
      certificateUrl: `/api/certificates/${certificateId}/download`,
      verificationUrl: `/api/certificates/${certificateId}`,
      certificateHash,
      stellarTx,
      status: "active",
      version: 1,
      shareTokenVersion: 1,
    });
  }

  async getCertificateById(idOrCertificateId) {
    const certificate = await Certificate.findOne(buildCertificateFilter(idOrCertificateId))
      .populate("user", "name")
      .populate({
        path: "course",
        select: "title category createdBy",
        populate: { path: "createdBy", select: "name" },
      });
    if (!certificate) throw new Error("Certificate not found");
    return certificate;
  }

  async getCertificateForDownload(idOrCertificateId) {
    const certificate = await Certificate.findOne(buildCertificateFilter(idOrCertificateId))
      .select(
        "certificateId user course learnerName courseTitle completionDate instructorName instructorSignature verificationUrl certificateHash stellarTx status version shareTokenVersion revokedAt",
      )
      .populate("course", "createdBy");
    if (!certificate) return null;
    return certificate;
  }

  formatVerificationResponse(certificate) {
    const status = certificate.status || "active";
    const isActive = status === "active";
    const completedAtStr = certificate.completionDate
      ? new Date(certificate.completionDate).toISOString().split("T")[0]
      : new Date().toISOString().split("T")[0];

    return {
      valid: isActive,
      status,
      certificate: {
        id: certificate.certificateId,
        course: certificate.courseTitle || certificate.course?.title || "Course",
        completed_at: completedAtStr,
        version: certificate.version || 1,
        ...(isActive ? { stellar_tx: certificate.stellarTx || certificate.certificateHash } : {}),
      },
    };
  }

  async getUserCertificates(userId) {
    return await Certificate.find({ user: userId })
      .select("certificateId course completionDate verificationUrl certificateUrl status version")
      .populate("course", "title category thumbnail rating")
      .sort({ createdAt: -1 });
  }

  async revokeCertificate(idOrCertificateId, { reason = "revoked_by_authority" } = {}) {
    const cert = await Certificate.findOne(buildCertificateFilter(idOrCertificateId));
    if (!cert) return null;
    cert.status = "revoked";
    cert.revokedAt = new Date();
    cert.revocationReason = String(reason || "revoked").slice(0, 280);
    cert.version = (Number(cert.version) || 1) + 1;
    cert.shareTokenVersion = (Number(cert.shareTokenVersion) || 1) + 1;
    await cert.save();
    invalidateCachedCertificatePdf(cert.certificateId);
    return cert;
  }

  async rotateShareTokens(idOrCertificateId) {
    const cert = await Certificate.findOne(buildCertificateFilter(idOrCertificateId));
    if (!cert) return null;
    cert.shareTokenVersion = (Number(cert.shareTokenVersion) || 1) + 1;
    await cert.save();
    return cert;
  }

  async generatePDFBuffer(certificate) {
    if ((certificate.status || "active") !== "active") {
      throw new Error("Certificate is not active");
    }
    const ver = Number(certificate.version) || 1;
    const cached = getCachedCertificatePdf(certificate.certificateId, ver);
    if (cached) return cached;

    const sanitizedPayload = sanitizeCertificatePdfInput(certificate);
    const buffer = await generateCertificatePDF(sanitizedPayload);
    if (!Buffer.isBuffer(buffer) || buffer.length > MAX_CERTIFICATE_PDF_BYTES) {
      throw new Error("Generated certificate PDF exceeded size limit");
    }
    setCachedCertificatePdf(certificate.certificateId, ver, buffer);
    return buffer;
  }
}

export default new CertificateService();
