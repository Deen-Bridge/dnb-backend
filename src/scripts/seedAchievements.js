import dotenv from "dotenv";
import mongoose from "mongoose";
import { seedAchievements } from "../services/gamification.js";

dotenv.config();

export async function runSeedAchievementsCli(uri = process.env.MONGO_URI) {
  if (!uri) {
    throw new Error("MONGO_URI is required");
  }
  const needsDisconnect = mongoose.connection.readyState === 0;
  if (needsDisconnect) {
    await mongoose.connect(uri);
  }
  try {
    const summary = await seedAchievements();
    console.log(JSON.stringify({ event: "seed_achievements_complete", ...summary }));
    return summary;
  } finally {
    if (needsDisconnect) {
      await mongoose.disconnect();
    }
  }
}

if (process.argv[1]?.endsWith("seedAchievements.js")) {
  try {
    await runSeedAchievementsCli();
  } catch (error) {
    console.error(JSON.stringify({ event: "seed_achievements_failed", code: error.code || "SEED_ERROR", message: error.message }));
    process.exitCode = 1;
  }
}
