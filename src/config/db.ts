import { logger } from "../lib/logger";
import mongoose from "mongoose";
import { env } from "./env";
import dns from "dns";

// Some local networks' default DNS resolver can't answer SRV queries
// (needed for mongodb+srv:// URIs); fall back to a public resolver.
dns.setServers(["8.8.8.8", ...dns.getServers()]);

export const connectDB = async (): Promise<void> => {
  if (mongoose.connection.readyState >= 1) return;
  try {
    await mongoose.connect(env.MONGO_URI);
    logger.info("MongoDB Connected");
  } catch (err) {
    logger.error({ err: err }, "MongoDB Connection Error");
    throw err;
  }
};

