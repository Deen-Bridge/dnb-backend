import Transaction from "../models/Transaction.js";
import CourseProgress from "../models/CourseProgress.js";
import Achievement from "../models/achievement.model.js";
import UserAchievement from "../models/user-achievement.model.js";
import GamificationProfile from "../models/gamification-profile.model.js";
import logger from "../config/logger.js";
import definitions from "../data/achievements.json" with { type: "json" };

const LEVEL_XP = 100;
const VALID_TIERS = new Set(["bronze", "silver", "gold"]);
const VALID_CRITERIA_TYPES = new Set(["donations", "courses_completed"]);

let inFlightSeedPromise = null;

export class AchievementDefinitionError extends Error {
  constructor(message, details = []) {
    super(message);
    this.name = "AchievementDefinitionError";
    this.code = "INVALID_ACHIEVEMENT_DEFINITIONS";
    this.statusCode = 500;
    this.details = details;
  }
}

export class AchievementsNotSeededError extends Error {
  constructor(message = "Achievement definitions have not been initialized. Run `npm run seed:achievements`.") {
    super(message);
    this.name = "AchievementsNotSeededError";
    this.code = "ACHIEVEMENTS_NOT_SEEDED";
    this.statusCode = 503;
  }
}

export const levelForXp = (xp) => Math.max(1, Math.floor(Math.sqrt(Math.max(0, xp) / LEVEL_XP)) + 1);

export function validateAchievementDefinitions(candidateDefinitions = definitions) {
  if (!Array.isArray(candidateDefinitions) || candidateDefinitions.length === 0) {
    const err = new AchievementDefinitionError("Achievement definitions must be a non-empty array.");
    logger.error({ event: "achievement_definitions_invalid", reason: "empty_or_non_array" }, err.message);
    throw err;
  }

  const errors = [];
  const seenSlugs = new Set();

  candidateDefinitions.forEach((def, index) => {
    if (!def || typeof def !== "object") {
      errors.push(`definitions[${index}] must be an object`);
      return;
    }
    if (typeof def.slug !== "string" || !def.slug.trim()) {
      errors.push(`definitions[${index}].slug must be a non-empty string`);
    } else if (seenSlugs.has(def.slug)) {
      errors.push(`definitions[${index}].slug '${def.slug}' is duplicated`);
    } else {
      seenSlugs.add(def.slug);
    }
    if (typeof def.name !== "string" || !def.name.trim()) {
      errors.push(`definitions[${index}].name must be a non-empty string`);
    }
    if (typeof def.description !== "string" || !def.description.trim()) {
      errors.push(`definitions[${index}].description must be a non-empty string`);
    }
    if (!VALID_TIERS.has(def.tier)) {
      errors.push(`definitions[${index}].tier '${def.tier}' is invalid`);
    }
    if (!VALID_CRITERIA_TYPES.has(def.criteriaType)) {
      errors.push(`definitions[${index}].criteriaType '${def.criteriaType}' is invalid`);
    }
    if (typeof def.threshold !== "number" || !Number.isFinite(def.threshold) || def.threshold < 1) {
      errors.push(`definitions[${index}].threshold must be a number >= 1`);
    }
    if (typeof def.xp !== "number" || !Number.isFinite(def.xp) || def.xp < 0) {
      errors.push(`definitions[${index}].xp must be a number >= 0`);
    }
  });

  if (errors.length > 0) {
    const err = new AchievementDefinitionError(
      `Invalid achievement definitions (${errors.length} error(s)): ${errors.join("; ")}`,
      errors
    );
    logger.error({ event: "achievement_definitions_invalid", errorCount: errors.length, errors }, err.message);
    throw err;
  }

  return candidateDefinitions;
}

async function runBulkSeed(validatedDefinitions) {
  const operations = validatedDefinitions.map((definition) => ({
    updateOne: {
      filter: { slug: definition.slug },
      update: { $set: definition },
      upsert: true,
    },
  }));

  try {
    const result = await Achievement.bulkWrite(operations, { ordered: false });
    const summary = {
      seeded: validatedDefinitions.length,
      upsertedCount: result.upsertedCount ?? 0,
      modifiedCount: result.modifiedCount ?? 0,
      matchedCount: result.matchedCount ?? 0,
    };
    logger.info({ event: "achievements_seeded", ...summary }, "Achievement definitions seeded");
    return summary;
  } catch (error) {
    // Under multi-process concurrent initialization on an empty collection,
    // MongoDB can raise E11000 duplicate key on the unique slug index for a
    // racing upsert. Retry once idempotently against the now-inserted documents.
    const isDuplicateKey = error?.code === 11000 || error?.writeErrors?.every((e) => e.code === 11000);
    if (!isDuplicateKey) {
      logger.error({ event: "achievements_seed_failed", error: error.message }, "Achievement seed failed");
      throw error;
    }
    const retryResult = await Achievement.bulkWrite(operations, { ordered: false });
    const summary = {
      seeded: validatedDefinitions.length,
      upsertedCount: retryResult.upsertedCount ?? 0,
      modifiedCount: retryResult.modifiedCount ?? 0,
      matchedCount: retryResult.matchedCount ?? 0,
      retriedDuplicateKey: true,
    };
    logger.info({ event: "achievements_seeded", ...summary }, "Achievement definitions seeded after concurrent upsert retry");
    return summary;
  }
}

export async function seedAchievements(customDefinitions = definitions) {
  const validated = validateAchievementDefinitions(customDefinitions);

  // Coalesce concurrent default-seed invocations inside the same process.
  if (customDefinitions === definitions && inFlightSeedPromise) {
    return inFlightSeedPromise;
  }

  const execution = runBulkSeed(validated);
  if (customDefinitions === definitions) {
    inFlightSeedPromise = execution.finally(() => {
      inFlightSeedPromise = null;
    });
    return inFlightSeedPromise;
  }
  return execution;
}

export async function listAchievements() {
  const achievements = await Achievement.find({}).sort({ category: 1, threshold: 1 }).lean();
  if (achievements.length === 0) {
    const err = new AchievementsNotSeededError();
    logger.error({ event: "achievements_not_seeded" }, err.message);
    throw err;
  }
  return achievements;
}

async function countsForUser(userId) {
  const [donations, courses] = await Promise.all([
    Transaction.countDocuments({ buyer: userId, type: "donation", status: "confirmed" }),
    CourseProgress.countDocuments({ user: userId, $or: [{ percentComplete: 100 }, { completedAt: { $ne: null } }] }),
  ]);
  return { donations, courses_completed: courses };
}

export async function getUserAchievements(userId) {
  const [counts, profile, earned] = await Promise.all([
    countsForUser(userId),
    GamificationProfile.findOne({ user: userId }).lean(),
    UserAchievement.find({ user: userId }).populate("achievement").lean(),
  ]);
  const fallbackXp = earned.reduce((total, item) => total + (item.xpAwarded ?? item.achievement?.xp ?? 0), 0);
  return {
    counts,
    profile: profile || { user: userId, xp: fallbackXp, level: levelForXp(fallbackXp), lastEvaluatedAt: null },
    achievements: earned,
    newlyAwarded: [],
  };
}

export async function evaluateUser(userId) {
  const achievements = await Achievement.find({}).sort({ threshold: 1 });
  if (achievements.length === 0) {
    const err = new AchievementsNotSeededError();
    logger.error({ event: "achievements_not_seeded", operation: "evaluateUser" }, err.message);
    throw err;
  }
  const counts = await countsForUser(userId);
  const profile = await GamificationProfile.findOneAndUpdate(
    { user: userId }, { $setOnInsert: { user: userId } }, { upsert: true, new: true }
  );
  const newlyAwarded = [];
  for (const achievement of achievements) {
    if ((counts[achievement.criteriaType] ?? 0) < achievement.threshold) continue;
    const awarded = await UserAchievement.findOneAndUpdate(
      { user: userId, achievement: achievement._id },
      { $setOnInsert: { user: userId, achievement: achievement._id, xpAwarded: achievement.xp } },
      { upsert: true, new: true, rawResult: true }
    );
    if (awarded.lastErrorObject?.updatedExisting === false) newlyAwarded.push(achievement);
  }
  const earned = await UserAchievement.find({ user: userId }).populate("achievement");
  const xp = earned.reduce((total, item) => total + (item.xpAwarded ?? item.achievement?.xp ?? 0), 0);
  profile.xp = xp;
  profile.level = levelForXp(xp);
  profile.lastEvaluatedAt = new Date();
  await profile.save();
  return { counts, profile, achievements: earned, newlyAwarded };
}

export async function getLeaderboard(limit = 25) {
  return GamificationProfile.find({}).sort({ xp: -1, level: -1 }).limit(Math.min(limit, 100)).populate("user", "name avatar stellarWallet.publicKey");
}
