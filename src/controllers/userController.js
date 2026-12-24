import User from "../models/User.js";
import mongoose from "mongoose";
import cloudinary from "../utils/cloudinary.js";
import Course from "../models/Course.js";
import Book from "../models/Book.js";
import logger from "../config/logger.js";
import { createPrivacyRequest } from "../services/privacyWorkflowService.js";
import { validateMagicBytes } from "../utils/fileValidation.js";
import CourseProgress from "../models/CourseProgress.js";
import {
  createFollowNotification,
  createUnfollowNotification,
} from "./notificationController.js";
import badgeService from "../services/badge.service.js";
import { scanUpload } from "../security/uploadScanner.js";
import {
  resolveUserProfileVariant,
  toAdminUserDto,
  toPublicUserDto,
  toSelfUserDto,
} from "../utils/userProfileDto.js";
import {
  invalidateUserAccountStateCache,
  invalidateUserProfileCache,
  invalidateUserRelationshipCache,
} from "../utils/userCacheInvalidation.js";

const PUBLIC_FIELDS =
  "name avatar bio role interests gender age country language verifiedEducator";

// Update user profile (including avatar upload to Cloudinary)
export const updateUser = async (req, res) => {
  try {
    if (
      req.user.role !== "admin" &&
      req.user._id.toString() !== req.params.id
    ) {
      return res.status(403).json({
        success: false,
        message: "Not authorized to update this profile",
      });
    }

    const updates = req.body;
    let avatarUrl = updates.avatar;

    // If avatar file is uploaded, upload to Cloudinary with timeout
    if (req.file) {
      const isValid = await validateMagicBytes(req.file.buffer, [
        "image/jpeg",
        "image/png",
        "image/webp",
      ]);
      if (!isValid) {
        return res
          .status(400)
          .json({
            success: false,
            message:
              "Invalid file content. Magic bytes do not match expected image types.",
            data: null,
          });
      }

      try {
        await scanUpload({
          buffer: req.file.buffer,
          originalName: req.file.originalname,
          mimeType: req.file.mimetype,
        });
      } catch (scanError) {
        logger.warn({ code: scanError.code, sha256: scanError.cause?.sha256 }, "Avatar upload quarantined");
        return res.status(scanError.code === "MALWARE_DETECTED" ? 400 : 503).json({
          success: false,
          message: "Avatar upload could not be cleared for publication.",
        });
      }

      try {
        const result = await Promise.race([
          new Promise((resolve, reject) => {
            const stream = cloudinary.uploader.upload_stream(
              { folder: "user-avatars" },
              (error, result) => {
                if (error) reject(error);
                else resolve(result);
              },
            );
            stream.end(req.file.buffer);
          }),
          new Promise((_, reject) =>
            setTimeout(
              () => reject(new Error("Cloudinary upload timeout")),
              10000,
            ),
          ),
        ]);
        avatarUrl = result.secure_url;
      } catch (uploadError) {
        logger.error("Avatar upload error:", uploadError);
        return res.status(500).json({
          success: false,
          message: "Failed to upload avatar. Please try again.",
        });
      }
    }

    // Validate updates
    const allowedUpdates = [
      "name",
      "email",
      "bio",
      "age",
      "avatar",
      "language",
      "gender",
      "country",
      "interests",
    ];
    const filteredUpdates = Object.keys(updates)
      .filter((key) => allowedUpdates.includes(key))
      .reduce((obj, key) => {
        obj[key] = updates[key];
        return obj;
      }, {});

    if (avatarUrl) filteredUpdates.avatar = avatarUrl;

    const user = await User.findByIdAndUpdate(req.params.id, filteredUpdates, {
      new: true,
      runValidators: true,
    });

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    await invalidateUserProfileCache(req.params.id, "profile_update");

    res.status(200).json({
      success: true,
      user: toSelfUserDto(user),
    });
  } catch (error) {
    logger.error("Profile update error:", error);

    if (error.code === 11000 || error.message?.includes("E11000")) {
      return res.status(409).json({
        success: false,
        message: "A user with this email already exists",
      });
    }

    res.status(500).json({
      success: false,
      message: "Failed to update profile. Please try again.",
      error: error.message,
    });
  }
};

// Get user by ID
export const getUser = async (req, res) => {
  try {
    const { variant } = resolveUserProfileVariant(req, req.params.id);
    let query = User.findById(req.params.id);
    if (typeof query.lean === "function") {
      query = query.lean();
    }

    if (variant === "public") {
      query.select(PUBLIC_FIELDS);
    } else {
      query.select(
        "-password -twoFactor.secret -twoFactor.pendingSecret -twoFactor.recoveryCodes -resetTokenHash -resetTokenExpiry",
      );
    }

    const user = await query;
    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    let badges = [];
    try {
      badges = await badgeService.getUserBadges(user._id);
    } catch (_err) {
      badges = [];
    }

    const dto =
      variant === "self"
        ? toSelfUserDto(user, badges)
        : variant === "admin"
          ? toAdminUserDto(user, badges)
          : toPublicUserDto(user, badges);

    res.status(200).json({
      success: true,
      user: dto,
    });
  } catch (error) {
    logger.error("Get user error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch user. Please try again.",
      error: error.message,
    });
  }
};

// Delete user
export const deleteUser = async (req, res) => {
  try {
    if (
      req.user.role !== "admin" &&
      req.user._id.toString() !== req.params.id
    ) {
      return res.status(403).json({
        success: false,
        message: "Not authorized to delete this user",
      });
    }

    const user = await User.findById(req.params.id).select("_id");
    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }
    const requestKey =
      req.headers["idempotency-key"] ||
      req.headers["x-idempotency-key"] ||
      `legacy-delete:${req.params.id}`;
    const result = await createPrivacyRequest({
      userId: user._id,
      type: "delete",
      requestKey,
      req,
    });

    await invalidateUserAccountStateCache(req.params.id);

    res.status(202).json({
      success: true,
      message: "Account deletion workflow accepted",
      requestId: result.request._id,
      status: result.request.status,
      progress: result.request.progress,
    });
  } catch (error) {
    logger.error("Delete user error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to delete user. Please try again.",
      error: error.message,
    });
  }
};

// Follow a user
export const followUser = async (req, res) => {
  try {
    const { userId } = req.params; // ID of user to follow
    const currentUserId = req.user._id; // Current user from auth middleware

    // Check if user is trying to follow themselves
    if (currentUserId.toString() === userId) {
      return res.status(400).json({
        success: false,
        message: "You cannot follow yourself",
      });
    }

    // Check if user to follow exists
    const userToFollow = await User.findOne({ _id: userId, isActive: true });
    if (!userToFollow) {
      return res.status(404).json({
        success: false,
        message: "User to follow not found",
      });
    }

    // $addToSet makes retries and concurrent duplicate requests idempotent.
    // The compensating pull prevents a one-sided edge if the second write
    // fails after the first succeeds.
    const [followingUpdate, followerUpdate] = await Promise.all([
      User.updateOne(
        { _id: currentUserId, isActive: true },
        { $addToSet: { following: userId } },
      ),
      User.updateOne(
        { _id: userId, isActive: true },
        { $addToSet: { followers: currentUserId } },
      ),
    ]);
    if (
      followingUpdate.matchedCount !== 1 ||
      followerUpdate.matchedCount !== 1
    ) {
      await Promise.all([
        User.updateOne(
          { _id: currentUserId },
          { $pull: { following: userId } },
        ),
        User.updateOne(
          { _id: userId },
          { $pull: { followers: currentUserId } },
        ),
      ]);
      throw new Error("Unable to update follow relationship");
    }

    // Emit follow notification asynchronously
    if (followingUpdate.modifiedCount === 1) {
      createFollowNotification(currentUserId, userId).catch((err) =>
        logger.error("Error creating follow notification:", err),
      );
    }

    await invalidateUserRelationshipCache(currentUserId, userId);

    res.status(200).json({
      success: true,
      message: "Successfully followed user",
    });
  } catch (error) {
    logger.error("Follow user error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to follow user. Please try again.",
      error: error.message,
    });
  }
};

// Unfollow a user
export const unfollowUser = async (req, res) => {
  try {
    const { userId } = req.params; // ID of user to unfollow
    const currentUserId = req.user._id; // Current user from auth middleware

    // Check if user is trying to unfollow themselves
    if (currentUserId.toString() === userId) {
      return res.status(400).json({
        success: false,
        message: "You cannot unfollow yourself",
      });
    }

    // Check if user to unfollow exists
    const userToUnfollow = await User.findOne({ _id: userId, isActive: true });
    if (!userToUnfollow) {
      return res.status(404).json({
        success: false,
        message: "User to unfollow not found",
      });
    }

    const [followingUpdate, followerUpdate] = await Promise.all([
      User.updateOne(
        { _id: currentUserId, isActive: true },
        { $pull: { following: userId } },
      ),
      User.updateOne(
        { _id: userId, isActive: true },
        { $pull: { followers: currentUserId } },
      ),
    ]);
    if (
      followingUpdate.matchedCount !== 1 ||
      followerUpdate.matchedCount !== 1
    ) {
      throw new Error("Unable to update follow relationship");
    }

    // Emit unfollow notification asynchronously
    if (followingUpdate.modifiedCount === 1) {
      createUnfollowNotification(currentUserId, userId).catch((err) =>
        logger.error("Error creating unfollow notification:", err),
      );
    }

    await invalidateUserRelationshipCache(currentUserId, userId);

    res.status(200).json({
      success: true,
      message: "Successfully unfollowed user",
    });
  } catch (error) {
    logger.error("Unfollow user error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to unfollow user. Please try again.",
      error: error.message,
    });
  }
};

const getSocialGraphPage = async (userId, field, page, limit) => {
  const skip = (page - 1) * limit;
  const [row] = await User.aggregate([
    { $match: { _id: new mongoose.Types.ObjectId(userId) } },
    {
      $project: {
        ids: { $slice: [`$${field}`, skip, limit] },
        count: { $size: `$${field}` },
      },
    },
  ]);
  if (!row) return null;
  const users = await User.find({ _id: { $in: row.ids } })
    .select("name avatar role")
    .lean();
  const byId = new Map(users.map((user) => [String(user._id), user]));
  return {
    users: row.ids.map((id) => byId.get(String(id))).filter(Boolean),
    count: row.count,
  };
};

// Get user's followers
export const getFollowers = async (req, res) => {
  try {
    const { userId } = req.params;

    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(
      Math.max(parseInt(req.query.limit, 10) || 20, 1),
      50,
    );
    if (!mongoose.Types.ObjectId.isValid(userId))
      return res
        .status(404)
        .json({ success: false, message: "User not found" });
    const result = await getSocialGraphPage(userId, "followers", page, limit);
    if (!result) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    res.status(200).json({
      success: true,
      followers: result.users,
      count: result.count,
      page,
      limit,
    });
  } catch (error) {
    logger.error("Get followers error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch followers. Please try again.",
      error: error.message,
    });
  }
};

// Get users that a user is following
export const getFollowing = async (req, res) => {
  try {
    const { userId } = req.params;

    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(
      Math.max(parseInt(req.query.limit, 10) || 20, 1),
      50,
    );
    if (!mongoose.Types.ObjectId.isValid(userId))
      return res
        .status(404)
        .json({ success: false, message: "User not found" });
    const result = await getSocialGraphPage(userId, "following", page, limit);
    if (!result) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    res.status(200).json({
      success: true,
      following: result.users,
      count: result.count,
      page,
      limit,
    });
  } catch (error) {
    logger.error("Get following error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch following. Please try again.",
      error: error.message,
    });
  }
};

// Get follower count only
export const getFollowersCount = async (req, res) => {
  try {
    const { userId } = req.params;

    const user = await User.findById(userId).select("followers");

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    res.status(200).json({
      success: true,
      followersCount: user.followers.length,
    });
  } catch (error) {
    logger.error("Get followers count error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch followers count. Please try again.",
      error: error.message,
    });
  }
};

// Get following count only
export const getFollowingCount = async (req, res) => {
  try {
    const { userId } = req.params;

    const user = await User.findById(userId).select("following");

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    res.status(200).json({
      success: true,
      followingCount: user.following.length,
    });
  } catch (error) {
    logger.error("Get following count error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch following count. Please try again.",
      error: error.message,
    });
  }
};

// Check if current user is following another user
export const checkIfFollowing = async (req, res) => {
  try {
    const { userId } = req.params; // User to check if following
    const currentUserId = req.user._id; // Current user from auth middleware

    const currentUser = await User.findById(currentUserId).select("following");

    if (!currentUser) {
      return res.status(404).json({
        success: false,
        message: "Current user not found",
      });
    }

    const isFollowing = currentUser.following.includes(userId);

    res.status(200).json({
      success: true,
      isFollowing,
    });
  } catch (error) {
    logger.error("Check following status error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to check following status. Please try again.",
      error: error.message,
    });
  }
};

// Get personalized recommendations based on user interests
export const getLearningDashboard = async (req, res) => {
  try {
    const userId = req.user._id;
    const { status = "in-progress" } = req.query;

    const progressRecords = await CourseProgress.find({ user: userId })
      .sort({ updatedAt: -1 })
      .populate("course", "title thumbnail createdBy")
      .lean();

    const courses = progressRecords
      .filter((record) => {
        if (status === "completed") return record.percentComplete >= 100;
        return record.percentComplete < 100;
      })
      .map((record) => ({
        _id: record.course?._id,
        title: record.course?.title || "Course",
        thumbnail: record.course?.thumbnail || null,
        percentComplete: record.percentComplete || 0,
        lastLesson: record.lastLesson,
        lastPositionSeconds: record.lastPositionSeconds || 0,
        completedAt: record.completedAt,
        updatedAt: record.updatedAt,
      }));

    res.status(200).json({ success: true, courses });
  } catch (error) {
    logger.error("Get learning dashboard error:", error);
    res
      .status(500)
      .json({ success: false, message: "Failed to fetch learning dashboard" });
  }
};

// Canonical progress contract consumed by the frontend. The user scope comes
// only from protect(req), never from a caller-supplied identifier.
export const getProgressCourses = async (req, res) => {
  try {
    const userId = req.user._id;
    const status = ["in-progress", "completed", "all"].includes(
      req.query.status,
    )
      ? req.query.status
      : "in-progress";
    const records = await CourseProgress.find({ user: userId })
      .sort({ updatedAt: -1 })
      .populate("course", "title thumbnail createdBy")
      .lean();

    const courses = records
      .filter((record) => {
        if (!record.course) return false;
        if (status === "completed") return record.percentComplete >= 100;
        if (status === "in-progress") return record.percentComplete < 100;
        return true;
      })
      .map((record) => ({
        courseId: record.course._id,
        title: record.course.title || "Course",
        thumbnail: record.course.thumbnail || null,
        percentComplete: record.percentComplete || 0,
        lastLesson: record.lastLesson,
        lastPositionSeconds: record.lastPositionSeconds || 0,
        completedAt: record.completedAt,
        updatedAt: record.updatedAt,
      }));

    return res.status(200).json({ success: true, courses, status });
  } catch (error) {
    logger.error("Get progress courses error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Failed to fetch course progress" });
  }
};

export const getRecommendations = async (req, res) => {
  try {
    const currentUserId = req.user._id; // Current user from auth middleware

    // Get current user with interests
    const currentUser = await User.findById(currentUserId).select("interests");

    if (!currentUser) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    // If user has no interests, return empty recommendations
    if (!currentUser.interests || currentUser.interests.length === 0) {
      return res.status(200).json({
        success: true,
        recommendations: {
          courses: [],
          books: [],
          message:
            "No interests set. Please update your profile with interests to get personalized recommendations.",
        },
      });
    }

    // Create regex patterns for case-insensitive matching
    const interestPatterns = currentUser.interests.map(
      (interest) => new RegExp(interest, "i"),
    );

    // Find courses that match user interests
    const recommendedCourses = await Course.find({
      category: { $in: interestPatterns },
    })
      .select("_id title description category price thumbnail createdBy")
      .populate("createdBy", "name avatar")
      .limit(5)
      .lean();

    // Find books that match user interests
    const recommendedBooks = await Book.find({
      category: { $in: interestPatterns },
    })
      .select("_id title description category price image author")
      .populate("author", "name avatar")
      .limit(5)
      .lean();

    // If not enough matches found, get some popular courses/books as fallback
    let fallbackCourses = [];
    let fallbackBooks = [];

    if (recommendedCourses.length < 5) {
      const remainingCount = 5 - recommendedCourses.length;
      fallbackCourses = await Course.find({
        _id: { $nin: recommendedCourses.map((c) => c._id) },
      })
        .select("_id title description category price thumbnail createdBy")
        .populate("createdBy", "name avatar")
        .limit(remainingCount)
        .lean();
    }

    if (recommendedBooks.length < 5) {
      const remainingCount = 5 - recommendedBooks.length;
      fallbackBooks = await Book.find({
        _id: { $nin: recommendedBooks.map((b) => b._id) },
      })
        .select("_id title description category price image author")
        .populate("author", "name avatar")
        .limit(remainingCount)
        .lean();
    }

    // Combine recommended and fallback results
    const finalCourses = [...recommendedCourses, ...fallbackCourses].slice(
      0,
      5,
    );
    const finalBooks = [...recommendedBooks, ...fallbackBooks].slice(0, 5);

    res.status(200).json({
      success: true,
      recommendations: {
        courses: finalCourses,
        books: finalBooks,
        userInterests: currentUser.interests,
        coursesCount: finalCourses.length,
        booksCount: finalBooks.length,
      },
    });
  } catch (error) {
    logger.error("Get recommendations error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch recommendations. Please try again.",
      error: error.message,
    });
  }
};

// Get user statistics
export const getUserStats = async (req, res) => {
  try {
    const userId = req.params.id;

    // Get user
    const user = await User.findById(userId)
      .select("_id createdAt purchasedBooks")
      .lean();
    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    // Parallelize counting courses enrolled and books read
    const [coursesEnrolled, booksReadCount] = await Promise.all([
      Course.countDocuments({ enrolledUsers: userId }),
      Book.countDocuments({ purchasedBy: userId }),
    ]);

    const booksRead =
      booksReadCount ||
      (Array.isArray(user.purchasedBooks) ? user.purchasedBooks.length : 0);

    // Calculate total uptime (days since user joined)
    const accountCreatedDate = user.createdAt || new Date();
    const now = new Date();
    const diffTime = Math.abs(now - accountCreatedDate);
    const totalUptime = Math.ceil(diffTime / (1000 * 60 * 60 * 24)); // Convert to days

    // Return stats
    res.status(200).json({
      success: true,
      coursesEnrolled,
      booksRead,
      totalUptime,
    });
  } catch (error) {
    logger.error("Get user stats error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch user statistics.",
      error: error.message,
    });
  }
};
