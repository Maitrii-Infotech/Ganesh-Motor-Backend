import { env } from "./src/config/env"; // loads .env and validates settings first
import app from "./src/app";
import { connectDB } from "./src/config/db";
import cron from "node-cron";
import mongoose from "mongoose";
import { processDueInstallments } from "./src/services/loanService";
import { logger } from "./src/lib/logger";

const runDueInstallments = async (trigger: "startup" | "daily") => {
  try {
    const r = await processDueInstallments();
    logger.info({ trigger, processed: r.processed, skipped: r.skipped }, "Due-installment job finished");
  } catch (err) {
    logger.error({ err, trigger }, "Due-installment job failed");
  }
};

let dailyJob: ReturnType<typeof cron.schedule> | undefined;

connectDB().then(() => {
  // Run once on startup to catch any missed promotions
  void runDueInstallments("startup");
  // Every day at midnight
  dailyJob = cron.schedule("0 0 * * *", () => runDueInstallments("daily"));
});

const server = app.listen(env.PORT, () => {
  logger.info({ port: env.PORT, env: env.NODE_ENV }, "Server listening");
});
// Bulk uploads (thousands of rows) can take a while; don't let the socket
// get cut off mid-request.
server.setTimeout(10 * 60 * 1000);

// pm2 restart / deploy sends SIGINT or SIGTERM: stop taking requests, let
// in-flight ones finish (up to 25 s), then close the DB connection.
let shuttingDown = false;
const shutdown = (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, "Shutting down");
  dailyJob?.stop();
  const force = setTimeout(() => {
    logger.warn("Forced exit: requests still open after 25 s");
    process.exit(1);
  }, 25_000);
  force.unref();
  server.close(async () => {
    await mongoose.disconnect().catch(() => undefined);
    logger.info("Shutdown complete");
    process.exit(0);
  });
  server.closeIdleConnections?.();
};
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("unhandledRejection", (err) => logger.error({ err }, "Unhandled promise rejection"));

export default app;
