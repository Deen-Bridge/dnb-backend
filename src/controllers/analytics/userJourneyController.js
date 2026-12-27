import {
  JourneyQueryValidationError,
  getUserJourney,
  getFlowPatterns,
  getPageStats,
  getJourneySummary,
  recordJourneyEvent,
  sanitizeAnalyticsPage,
  sanitizeEventMetadata,
  validateDateRange,
} from "../../services/analytics/journey-tracking-service.js";
import { recordAudit } from "../../services/audit/auditService.js";
import { AUDIT_ACTIONS } from "../../models/AuditLog.js";
import logger from "../../config/logger.js";

const isConsentDenied = (req) => {
  const dnt = String(req.headers?.["dnt"] || "").trim();
  const consent = String(req.headers?.["x-analytics-consent"] || "").trim().toLowerCase();
  return dnt === "1" || consent === "denied" || consent === "false";
};

const requireAdminScope = (req, res) => {
  if (!req.user || req.user.role !== "admin") {
    res.status(403).json({
      success: false,
      message: "Forbidden: Aggregate journey analytics require admin authorization",
    });
    return false;
  }
  return true;
};

const handleQueryError = (error, res, fallbackMessage) => {
  if (error instanceof JourneyQueryValidationError) {
    return res.status(error.statusCode).json({
      success: false,
      code: error.code,
      message: error.message,
    });
  }
  logger.error(fallbackMessage, error);
  return res.status(500).json({
    success: false,
    message: fallbackMessage,
  });
};

const auditAggregateAccess = (req, { endpoint, scope, dateRangeDays, suppressed = false, resultCount = 0 }) => {
  recordAudit({
    action: AUDIT_ACTIONS.ANALYTICS_JOURNEY_ACCESSED,
    actor: req.user?._id || null,
    req,
    targetType: "UserJourneyAnalytics",
    targetId: endpoint,
    status: "success",
    metadata: {
      role: req.user?.role,
      endpoint,
      scope,
      suppressed,
      resultCount,
      dateRangeDays: dateRangeDays ?? 0,
    },
  });
  logger.info(
    {
      event: "analytics_journey_access",
      endpoint,
      scope,
      actorRole: req.user?.role,
      suppressed,
      resultCount,
      dateRangeDays: dateRangeDays ?? 0,
    },
    "Journey analytics accessed"
  );
};

/**
 * GET /api/analytics/journey
 * Strictly self-scoped personal journey events for the authenticated caller.
 */
export const getJourneyHandler = async (req, res) => {
  try {
    const { sessionId, startDate, endDate, page, limit } = req.query;

    const result = await getUserJourney({
      userId: req.user._id,
      sessionId,
      startDate,
      endDate,
      page,
      limit,
    });

    return res.status(200).json({
      success: true,
      data: result.events,
      pagination: result.pagination,
    });
  } catch (error) {
    return handleQueryError(error, res, "Failed to fetch user journey");
  }
};

/**
 * GET /api/analytics/journey/admin/all
 * Admin-only audited journey query across users (optional userId filter).
 */
export const getAdminJourneyHandler = async (req, res) => {
  if (!requireAdminScope(req, res)) return;
  try {
    const { userId, sessionId, startDate, endDate, page, limit } = req.query;
    const { dateRangeDays } = validateDateRange({ startDate, endDate });

    const result = await getUserJourney({
      userId: userId || undefined,
      sessionId,
      startDate,
      endDate,
      page,
      limit,
    });

    auditAggregateAccess(req, {
      endpoint: "/api/analytics/journey/admin/all",
      scope: userId ? "admin_targeted" : "admin_all",
      dateRangeDays,
      resultCount: result.events.length,
    });

    return res.status(200).json({
      success: true,
      data: result.events,
      pagination: result.pagination,
    });
  } catch (error) {
    return handleQueryError(error, res, "Failed to fetch user journey");
  }
};

/**
 * GET /api/analytics/journey/summary
 * Admin-only aggregate summary metrics with minimum-cohort suppression.
 */
export const getJourneySummaryHandler = async (req, res) => {
  if (!requireAdminScope(req, res)) return;
  try {
    const { startDate, endDate } = req.query;
    const { dateRangeDays } = validateDateRange({ startDate, endDate });

    const summary = await getJourneySummary({ startDate, endDate });

    auditAggregateAccess(req, {
      endpoint: "/api/analytics/journey/summary",
      scope: "aggregate",
      dateRangeDays,
      suppressed: Boolean(summary.suppressed),
      resultCount: summary.totalEvents,
    });

    return res.status(200).json({
      success: true,
      data: summary,
    });
  } catch (error) {
    return handleQueryError(error, res, "Failed to fetch journey summary");
  }
};

/**
 * GET /api/analytics/journey/patterns
 * Admin-only common user flow patterns with minimum-cohort suppression.
 */
export const getFlowPatternsHandler = async (req, res) => {
  if (!requireAdminScope(req, res)) return;
  try {
    const { startDate, endDate, limit } = req.query;
    const { dateRangeDays } = validateDateRange({ startDate, endDate });

    const patterns = await getFlowPatterns({ startDate, endDate, limit });

    auditAggregateAccess(req, {
      endpoint: "/api/analytics/journey/patterns",
      scope: "aggregate",
      dateRangeDays,
      resultCount: patterns.length,
    });

    return res.status(200).json({
      success: true,
      data: patterns,
    });
  } catch (error) {
    return handleQueryError(error, res, "Failed to fetch flow patterns");
  }
};

/**
 * GET /api/analytics/journey/page-stats
 * Admin-only page visit statistics with minimum-cohort suppression.
 */
export const getPageStatsHandler = async (req, res) => {
  if (!requireAdminScope(req, res)) return;
  try {
    const { startDate, endDate, limit } = req.query;
    const { dateRangeDays } = validateDateRange({ startDate, endDate });

    const stats = await getPageStats({ startDate, endDate, limit });

    auditAggregateAccess(req, {
      endpoint: "/api/analytics/journey/page-stats",
      scope: "aggregate",
      dateRangeDays,
      resultCount: stats.length,
    });

    return res.status(200).json({
      success: true,
      data: stats,
    });
  } catch (error) {
    return handleQueryError(error, res, "Failed to fetch page stats");
  }
};

/**
 * POST /api/analytics/journey/events
 * Manually record a self-scoped journey event (honors consent opt-out).
 */
export const recordEventManuallyHandler = async (req, res) => {
  try {
    const { eventType, page, action, metadata } = req.body;

    if (!page) {
      return res.status(400).json({
        success: false,
        message: "page is required",
      });
    }

    if (isConsentDenied(req)) {
      return res.status(200).json({
        success: true,
        recorded: false,
        reason: "analytics_consent_denied",
      });
    }

    const event = await recordJourneyEvent({
      userId: req.user._id,
      sessionId: req.headers["x-session-id"] || req.user._id.toString(),
      eventType: eventType || "action",
      page: sanitizeAnalyticsPage(page),
      action: action || null,
      metadata: sanitizeEventMetadata(metadata || {}),
      userAgent: null,
    });

    if (!event) {
      return res.status(500).json({
        success: false,
        message: "Failed to record event",
      });
    }

    return res.status(201).json({
      success: true,
      data: {
        _id: event._id,
        eventType: event.eventType,
        page: sanitizeAnalyticsPage(event.page),
        action: event.action ?? null,
        createdAt: event.createdAt,
      },
    });
  } catch (error) {
    logger.error("Error recording journey event:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to record event",
    });
  }
};

export default {
  getJourneyHandler,
  getAdminJourneyHandler,
  getJourneySummaryHandler,
  getFlowPatternsHandler,
  getPageStatsHandler,
  recordEventManuallyHandler,
};
