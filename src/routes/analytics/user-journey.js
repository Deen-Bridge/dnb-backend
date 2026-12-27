import express from "express";
import { protect, authorizeRoles } from "../../middlewares/authMiddleware.js";
import { adminLimiter } from "../../middlewares/security.js";
import {
  getJourneyHandler,
  getAdminJourneyHandler,
  getFlowPatternsHandler,
  getPageStatsHandler,
  getJourneySummaryHandler,
  recordEventManuallyHandler,
} from "../../controllers/analytics/userJourneyController.js";

const router = express.Router();

// All journey analytics endpoints require authentication
router.use(protect);

// Self-scoped personal journey events (authenticated caller's own history only)
router.get("/", getJourneyHandler);

// Manually record a self-scoped journey event (honors DNT / x-analytics-consent)
router.post("/events", recordEventManuallyHandler);

// Admin-only, rate-limited, audited aggregate journey analytics
router.get("/summary", authorizeRoles("admin"), adminLimiter, getJourneySummaryHandler);
router.get("/patterns", authorizeRoles("admin"), adminLimiter, getFlowPatternsHandler);
router.get("/page-stats", authorizeRoles("admin"), adminLimiter, getPageStatsHandler);
router.get("/admin/all", authorizeRoles("admin"), adminLimiter, getAdminJourneyHandler);

export default router;
