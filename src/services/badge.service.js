import Badge from "../models/badge.model.js";
import UserBadge from "../models/user-badge.model.js";
import CourseProgress from "../models/CourseProgress.js";
import { DEFAULT_BADGES } from "../utils/badge-criteria.js";
import { invalidateUserBadgeCache } from "../utils/userCacheInvalidation.js";

export class BadgeService {
  async seedDefaultBadges() {
    for (const b of DEFAULT_BADGES) {
      await Badge.findOneAndUpdate(
        { slug: b.slug },
        { $setOnInsert: b },
        { upsert: true, new: true }
      );
    }
  }

  async checkAndAwardBadges(userId) {
    await this.seedDefaultBadges();

    const completedProgresses = await CourseProgress.find({
      user: userId,
      $or: [{ percentComplete: 100 }, { completedAt: { $ne: null } }],
    })
      .populate("course", "category")
      .lean();

    const completedCount = completedProgresses.length;

    const categoryCounts = {};
    for (const cp of completedProgresses) {
      if (cp.course && cp.course.category) {
        const cat = cp.course.category;
        categoryCounts[cat] = (categoryCounts[cat] || 0) + 1;
      }
    }

    const maxCategoryCount = Math.max(0, ...Object.values(categoryCounts));
    const [badges, ownedBadges] = await Promise.all([
      Badge.find().lean(),
      // One batched lookup instead of a findOne() per eligible badge.
      UserBadge.find({ user: userId }).select("badge").lean(),
    ]);
    const ownedBadgeIds = new Set(ownedBadges.map((ub) => String(ub.badge)));
    const newlyAwarded = [];

    for (const badge of badges) {
      let isEligible = false;

      if (badge.criteriaType === "courses_completed") {
        isEligible = completedCount >= badge.threshold;
      } else if (badge.criteriaType === "category_completed") {
        isEligible = maxCategoryCount >= badge.threshold;
      }

      if (isEligible) {
        if (!ownedBadgeIds.has(String(badge._id))) {
          try {
            const userBadge = await UserBadge.create({
              user: userId,
              badge: badge._id,
              metadata: {
                completedCount,
                maxCategoryCount,
              },
            });
            const populated = await UserBadge.findById(userBadge._id).populate("badge");
            newlyAwarded.push(populated);
          } catch (err) {
            if (!err.message?.includes("E11000") && err.code !== 11000) {
              throw err;
            }
          }
        }
      }
    }

    if (newlyAwarded.length > 0) {
      await invalidateUserBadgeCache(userId);
    }

    return newlyAwarded;
  }

  async getUserBadges(userId) {
    await this.checkAndAwardBadges(userId);
    return await UserBadge.find({ user: userId })
      // Keep the public response to the documented badge profile fields. In
      // particular, do not expose user-badge metadata or future model fields.
      .select("-_id badge awardedAt")
      .populate({
        path: "badge",
        select: "-_id name slug description icon category threshold",
      })
      .sort({ awardedAt: -1 });
  }

  async getAllBadges() {
    await this.seedDefaultBadges();
    return await Badge.find()
      .select("-_id name slug description icon category threshold")
      .sort({ threshold: 1, name: 1 });
  }
}

export default new BadgeService();
