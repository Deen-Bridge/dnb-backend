import mongoose from "mongoose";
import UserJourneyEvent from "../../models/user-journey-event.js";
import logger from "../../config/logger.js";

export const MIN_COHORT_SIZE = Math.max(
  5,
  Number.parseInt(process.env.JOURNEY_MIN_COHORT_SIZE || "5", 10) || 5
);
export const MAX_DATE_RANGE_DAYS = Math.max(
  1,
  Math.min(90, Number.parseInt(process.env.JOURNEY_MAX_DATE_RANGE_DAYS || "90", 10) || 90)
);
const MS_PER_DAY = 24 * 60 * 60 * 1000;

const SENSITIVE_METADATA_KEY_RE =
  /(token|secret|password|passwd|auth|cookie|email|phone|ssn|ip|credit|card|cvv|key|session|jwt|bearer|query)/i;

const OBJECT_ID_SEGMENT_RE = /\/[a-f0-9]{24}(?=\/|$)/gi;
const UUID_SEGMENT_RE =
  /\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\/|$)/gi;
const EMAIL_SEGMENT_RE = /\/[^/]*@[^/]*(?=\/|$)/g;
const NUMERIC_ID_SEGMENT_RE = /\/\d+(?=\/|$)/g;

export class JourneyQueryValidationError extends Error {
  constructor(message, code = "INVALID_JOURNEY_QUERY") {
    super(message);
    this.name = "JourneyQueryValidationError";
    this.code = code;
    this.statusCode = 400;
  }
}

/**
 * Strip query strings, fragments, and dynamic/identifying path segments
 * (ObjectIds, UUIDs, emails, numeric IDs) from page paths before exposing
 * or aggregating analytics.
 */
export const sanitizeAnalyticsPage = (rawPage) => {
  if (typeof rawPage !== "string") return "/";
  const trimmed = rawPage.trim();
  if (!trimmed) return "/";
  const withoutQuery = trimmed.split(/[?#]/)[0] || "/";
  const normalized = withoutQuery
    .replace(OBJECT_ID_SEGMENT_RE, "/:id")
    .replace(UUID_SEGMENT_RE, "/:id")
    .replace(EMAIL_SEGMENT_RE, "/:redacted")
    .replace(NUMERIC_ID_SEGMENT_RE, "/:id");
  return normalized.slice(0, 200) || "/";
};

/**
 * Strip sensitive metadata keys so raw identifiers, tokens, or query strings
 * never enter analytics storage or responses.
 */
export const sanitizeEventMetadata = (metadata) => {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    return {};
  }
  const safe = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (SENSITIVE_METADATA_KEY_RE.test(key)) continue;
    if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      safe[key] = typeof value === "string" ? value.slice(0, 120) : value;
    } else if (Array.isArray(value)) {
      safe[key] = value
        .filter((item) => typeof item === "string" && !SENSITIVE_METADATA_KEY_RE.test(item))
        .slice(0, 20);
    }
  }
  return safe;
};

/**
 * Minimize journey event fields returned by API endpoints: exclude raw
 * identifiers (ipHash, userAgent, referrer query strings, sensitive metadata).
 */
export const sanitizeEventForResponse = (event) => {
  if (!event || typeof event !== "object") return event;
  return {
    _id: event._id,
    eventType: event.eventType,
    page: sanitizeAnalyticsPage(event.page),
    action: event.action ?? null,
    duration: event.duration ?? null,
    metadata: sanitizeEventMetadata(event.metadata),
    createdAt: event.createdAt,
    updatedAt: event.updatedAt,
  };
};

/**
 * Validate and bound query date windows to prevent unbounded scans and
 * narrow-window re-identification attacks.
 */
export const validateDateRange = ({ startDate, endDate } = {}) => {
  let start = null;
  let end = null;

  if (startDate !== undefined && startDate !== null && startDate !== "") {
    start = new Date(startDate);
    if (Number.isNaN(start.getTime())) {
      throw new JourneyQueryValidationError("Invalid startDate parameter", "INVALID_DATE_RANGE");
    }
  }
  if (endDate !== undefined && endDate !== null && endDate !== "") {
    end = new Date(endDate);
    if (Number.isNaN(end.getTime())) {
      throw new JourneyQueryValidationError("Invalid endDate parameter", "INVALID_DATE_RANGE");
    }
  }
  if (start && end && start > end) {
    throw new JourneyQueryValidationError("startDate must be before or equal to endDate", "INVALID_DATE_RANGE");
  }

  let dateRangeDays = null;
  if (start && end) {
    dateRangeDays = Math.ceil((end.getTime() - start.getTime()) / MS_PER_DAY);
    if (dateRangeDays > MAX_DATE_RANGE_DAYS) {
      throw new JourneyQueryValidationError(
        `Date range cannot exceed ${MAX_DATE_RANGE_DAYS} days`,
        "DATE_RANGE_EXCEEDED"
      );
    }
  } else if (start && !end) {
    const now = new Date();
    dateRangeDays = Math.ceil(Math.max(0, now.getTime() - start.getTime()) / MS_PER_DAY);
    if (dateRangeDays > MAX_DATE_RANGE_DAYS) {
      throw new JourneyQueryValidationError(
        `Date range cannot exceed ${MAX_DATE_RANGE_DAYS} days`,
        "DATE_RANGE_EXCEEDED"
      );
    }
  }

  return { start, end, dateRangeDays };
};

const resolveCohortSize = (uniqueUsers, uniqueSessions) => {
  return uniqueUsers > 0 ? uniqueUsers : uniqueSessions;
};

/**
 * Record a single journey event with minimized page path and metadata.
 */
export const recordJourneyEvent = async (eventData) => {
  try {
    const sanitized = {
      ...eventData,
      page: sanitizeAnalyticsPage(eventData?.page),
      referrer: eventData?.referrer ? sanitizeAnalyticsPage(eventData.referrer) : null,
      metadata: sanitizeEventMetadata(eventData?.metadata),
    };
    const event = await UserJourneyEvent.create(sanitized);
    return event;
  } catch (error) {
    logger.error("Failed to record journey event:", error);
    return null;
  }
};

/**
 * Record multiple journey events in bulk.
 */
export const recordBulkJourneyEvents = async (events) => {
  try {
    const sanitized = events.map((eventData) => ({
      ...eventData,
      page: sanitizeAnalyticsPage(eventData?.page),
      referrer: eventData?.referrer ? sanitizeAnalyticsPage(eventData.referrer) : null,
      metadata: sanitizeEventMetadata(eventData?.metadata),
    }));
    const result = await UserJourneyEvent.insertMany(sanitized, {
      ordered: false,
    });
    return result;
  } catch (error) {
    logger.error("Failed to bulk record journey events:", error);
    return null;
  }
};

/**
 * Get a user's journey, replaying their events chronologically so the client
 * can reconstruct the exact path they took within a session.
 */
export const getUserJourney = async (filters = {}) => {
  const { userId, sessionId, startDate, endDate, page, limit = 50 } = filters;
  const { start, end } = validateDateRange({ startDate, endDate });

  const query = {};
  if (userId) query.userId = new mongoose.Types.ObjectId(userId);
  if (sessionId) query.sessionId = sessionId;
  if (start || end) {
    query.createdAt = {};
    if (start) query.createdAt.$gte = start;
    if (end) query.createdAt.$lte = end;
  }

  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 50));
  const safePage = Math.max(1, Number(page) || 1);
  const skip = (safePage - 1) * safeLimit;

  const [events, total] = await Promise.all([
    UserJourneyEvent.find(query)
      .sort({ createdAt: 1 })
      .skip(skip)
      .limit(safeLimit)
      .lean(),
    UserJourneyEvent.countDocuments(query),
  ]);

  return {
    events: events.map(sanitizeEventForResponse),
    pagination: {
      total,
      page: safePage,
      limit: safeLimit,
      pages: Math.ceil(total / safeLimit),
    },
  };
};

/**
 * Get common user flow patterns: the most frequent page-to-page
 * transitions across sessions, suppressing cohorts below MIN_COHORT_SIZE.
 */
export const getFlowPatterns = async (filters = {}) => {
  const { startDate, endDate, limit = 20, minCohortSize = MIN_COHORT_SIZE } = filters;
  const { start, end } = validateDateRange({ startDate, endDate });
  const effectiveMinCohort = Math.max(1, Number(minCohortSize) || MIN_COHORT_SIZE);

  const matchStage = {};
  if (start || end) {
    matchStage.createdAt = {};
    if (start) matchStage.createdAt.$gte = start;
    if (end) matchStage.createdAt.$lte = end;
  }

  const sessions = await UserJourneyEvent.aggregate([
    ...(Object.keys(matchStage).length > 0 ? [{ $match: matchStage }] : []),
    { $sort: { sessionId: 1, createdAt: 1 } },
    {
      $group: {
        _id: "$sessionId",
        pages: { $push: "$page" },
        userIds: { $addToSet: "$userId" },
        count: { $sum: 1 },
      },
    },
    { $match: { count: { $gte: 2 } } },
    { $limit: 500 },
  ]);

  const transitions = new Map();
  for (const session of sessions) {
    const pages = Array.isArray(session.pages) ? session.pages : [];
    const sessionUsers = (session.userIds || []).filter(Boolean).map((id) => String(id));
    for (let i = 0; i < pages.length - 1; i++) {
      const from = sanitizeAnalyticsPage(pages[i]);
      const to = sanitizeAnalyticsPage(pages[i + 1]);
      const key = `${from} -> ${to}`;
      let entry = transitions.get(key);
      if (!entry) {
        entry = { from, to, count: 0, sessions: new Set(), users: new Set() };
        transitions.set(key, entry);
      }
      entry.count += 1;
      entry.sessions.add(String(session._id));
      for (const uid of sessionUsers) {
        entry.users.add(uid);
      }
    }
  }

  return Array.from(transitions.values())
    .filter((entry) => resolveCohortSize(entry.users.size, entry.sessions.size) >= effectiveMinCohort)
    .sort((a, b) => b.count - a.count)
    .slice(0, Math.min(50, Math.max(1, Number(limit) || 20)))
    .map(({ from, to, count }) => ({ from, to, count }));
};

/**
 * Get page visit statistics (visits, unique sessions, unique users per page),
 * normalizing page paths and suppressing pages below MIN_COHORT_SIZE.
 */
export const getPageStats = async (filters = {}) => {
  const { startDate, endDate, limit = 50, minCohortSize = MIN_COHORT_SIZE } = filters;
  const { start, end } = validateDateRange({ startDate, endDate });
  const effectiveMinCohort = Math.max(1, Number(minCohortSize) || MIN_COHORT_SIZE);

  const matchStage = {};
  if (start || end) {
    matchStage.createdAt = {};
    if (start) matchStage.createdAt.$gte = start;
    if (end) matchStage.createdAt.$lte = end;
  }

  const pipeline = [
    ...(Object.keys(matchStage).length > 0 ? [{ $match: matchStage }] : []),
    {
      $group: {
        _id: "$page",
        visits: { $sum: 1 },
        uniqueSessions: { $addToSet: "$sessionId" },
        uniqueUsers: { $addToSet: "$userId" },
      },
    },
    {
      $project: {
        _id: 0,
        page: "$_id",
        visits: 1,
        uniqueSessions: { $size: "$uniqueSessions" },
        uniqueUsers: {
          $size: {
            $filter: {
              input: "$uniqueUsers",
              as: "u",
              cond: { $ne: ["$$u", null] },
            },
          },
        },
      },
    },
    { $sort: { visits: -1 } },
    { $limit: Math.min(200, Math.max(1, Number(limit) || 50) * 2) },
  ];

  const rows = await UserJourneyEvent.aggregate(pipeline);
  const merged = new Map();
  for (const row of rows) {
    const cleanPage = sanitizeAnalyticsPage(row.page);
    const prev = merged.get(cleanPage) || {
      page: cleanPage,
      visits: 0,
      uniqueSessions: 0,
      uniqueUsers: 0,
    };
    prev.visits += Number(row.visits) || 0;
    prev.uniqueSessions += Number(row.uniqueSessions) || 0;
    prev.uniqueUsers += Number(row.uniqueUsers) || 0;
    merged.set(cleanPage, prev);
  }

  return Array.from(merged.values())
    .filter((row) => resolveCohortSize(row.uniqueUsers, row.uniqueSessions) >= effectiveMinCohort)
    .sort((a, b) => b.visits - a.visits)
    .slice(0, Math.min(100, Math.max(1, Number(limit) || 50)));
};

/**
 * Get high-level journey summary metrics with small-cohort suppression.
 */
export const getJourneySummary = async (filters = {}) => {
  const { startDate, endDate, minCohortSize = MIN_COHORT_SIZE } = filters;
  const { start, end } = validateDateRange({ startDate, endDate });
  const effectiveMinCohort = Math.max(1, Number(minCohortSize) || MIN_COHORT_SIZE);

  const matchStage = {};
  if (start || end) {
    matchStage.createdAt = {};
    if (start) matchStage.createdAt.$gte = start;
    if (end) matchStage.createdAt.$lte = end;
  }

  const pipeline = [
    ...(Object.keys(matchStage).length > 0 ? [{ $match: matchStage }] : []),
    {
      $group: {
        _id: null,
        totalEvents: { $sum: 1 },
        uniqueSessions: { $addToSet: "$sessionId" },
        uniqueUsers: { $addToSet: "$userId" },
        pageVisits: {
          $sum: { $cond: [{ $eq: ["$eventType", "page_visit"] }, 1, 0] },
        },
        actions: {
          $sum: { $cond: [{ $eq: ["$eventType", "action"] }, 1, 0] },
        },
      },
    },
    {
      $project: {
        _id: 0,
        totalEvents: 1,
        uniqueSessions: { $size: "$uniqueSessions" },
        uniqueUsers: {
          $size: {
            $filter: {
              input: "$uniqueUsers",
              as: "u",
              cond: { $ne: ["$$u", null] },
            },
          },
        },
        pageVisits: 1,
        actions: 1,
      },
    },
  ];

  const [result] = await UserJourneyEvent.aggregate(pipeline);
  if (!result) {
    return {
      totalEvents: 0,
      uniqueSessions: 0,
      uniqueUsers: 0,
      pageVisits: 0,
      actions: 0,
      suppressed: false,
      minCohortSize: effectiveMinCohort,
    };
  }

  const cohortSize = resolveCohortSize(result.uniqueUsers, result.uniqueSessions);
  if (cohortSize < effectiveMinCohort) {
    return {
      totalEvents: 0,
      uniqueSessions: 0,
      uniqueUsers: 0,
      pageVisits: 0,
      actions: 0,
      suppressed: true,
      minCohortSize: effectiveMinCohort,
      reason: "cohort_below_minimum_threshold",
    };
  }

  return {
    ...result,
    suppressed: false,
    minCohortSize: effectiveMinCohort,
  };
};

export default {
  MIN_COHORT_SIZE,
  MAX_DATE_RANGE_DAYS,
  JourneyQueryValidationError,
  sanitizeAnalyticsPage,
  sanitizeEventMetadata,
  sanitizeEventForResponse,
  validateDateRange,
  recordJourneyEvent,
  recordBulkJourneyEvents,
  getUserJourney,
  getFlowPatterns,
  getPageStats,
  getJourneySummary,
};