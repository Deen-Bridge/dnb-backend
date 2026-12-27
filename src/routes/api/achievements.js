import express from "express";
import { authorizeRoles, protect } from "../../middlewares/authMiddleware.js";
import {
  AchievementDefinitionError,
  AchievementsNotSeededError,
  evaluateUser,
  getLeaderboard,
  getUserAchievements,
  listAchievements,
  seedAchievements,
} from "../../services/gamification.js";

const router = express.Router();

function handleAchievementError(error, res, next) {
  if (error instanceof AchievementsNotSeededError || error instanceof AchievementDefinitionError) {
    return res.status(error.statusCode).json({
      success: false,
      code: error.code,
      message: error.message,
    });
  }
  return next(error);
}

router.get("/", async (_req, res, next) => {
  try {
    const data = await listAchievements();
    res.set("Cache-Control", "public, max-age=300");
    return res.json({ success: true, data });
  } catch (error) {
    return handleAchievementError(error, res, next);
  }
});

router.get("/leaderboard", async (req, res, next) => {
  try {
    return res.json({ success: true, data: await getLeaderboard(Number(req.query.limit) || 25) });
  } catch (error) {
    return next(error);
  }
});

router.get("/me", protect, async (req, res, next) => {
  try {
    return res.json({ success: true, data: await getUserAchievements(req.user._id) });
  } catch (error) {
    return next(error);
  }
});

router.post("/evaluate", protect, async (req, res, next) => {
  try {
    return res.json({ success: true, data: await evaluateUser(req.user._id) });
  } catch (error) {
    return handleAchievementError(error, res, next);
  }
});

router.get("/user/:userId", async (req, res, next) => {
  try {
    return res.json({ success: true, data: await getUserAchievements(req.params.userId) });
  } catch (error) {
    return next(error);
  }
});

router.post("/seed", protect, authorizeRoles("admin"), async (_req, res, next) => {
  try {
    const summary = await seedAchievements();
    return res.json({ success: true, data: summary });
  } catch (error) {
    return handleAchievementError(error, res, next);
  }
});

export default router;
