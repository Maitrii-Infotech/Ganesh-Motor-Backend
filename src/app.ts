import { logger } from "./lib/logger";
import { env } from "./config/env";
import express from "express";
import mongoose from "mongoose";
import compression from "compression";
import loanRoutes from "./routes/loanRoutes";
import activityRoutes from "./routes/activityRoutes";
import v1Routes from "./v1/routes";
import userloginroutes from "./routes/userRoutes"
import verifyRoutes from "./routes/verifyRoutes"
import cors from "cors";
import { requireAuth } from "./middlewares/requireAuth";
import { bindRequestContext } from "./lib/requestContext";
import { requestLogger } from "./middlewares/requestLogger";
import { apiNotFound, errorHandler } from "./middlewares/errorHandler";
const app = express();

// Behind one reverse proxy (nginx on the VPS): makes req.ip the client's
// address for login rate limiting.
app.set("trust proxy", 1);
app.disable("x-powered-by");

// Middleware
// Request id + one log line per request; first so every later log has the id.
app.use(requestLogger);
// gzip JSON responses: list endpoints shrink ~8-10x over the wire.
app.use(compression());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static("public"));
app.use(cors({
  origin: [
    "https://ganesh-motor.maitriiinfotech.com",
    "https://ganesh-motor-frontend.vercel.app",
    "http://localhost:5173",
    "http://localhost:3000",
  ],
  credentials: true,
}));

app.get("/", (req, res) => {
  res.send("Backend is running! 🚀");
});

// Liveness: the process is up. No auth, no DB; for pm2/uptime monitors.
app.get("/health", (_req, res) => {
  res.json({ status: "ok", uptimeSeconds: Math.round(process.uptime()) });
});

// Readiness: the database answers a ping. 503 while it does not.
app.get("/ready", async (_req, res) => {
  try {
    if (mongoose.connection.readyState !== 1 || !mongoose.connection.db) throw new Error("not connected");
    await mongoose.connection.db.admin().command({ ping: 1 });
    res.json({ status: "ready", db: "up" });
  } catch {
    res.status(503).json({ status: "not-ready", db: "down" });
  }
});

// Every /api route needs a login token except POST /api/auth/login.
// Runs before the DB step so anonymous requests never reach the database.
app.use("/api", requireAuth);
// Remembers who is calling, so timeline entries record the user.
app.use("/api", bindRequestContext);

// Ensure DB connected before every API request
app.use("/api", async (_req: any, res: any, next: any) => {
  if (mongoose.connection.readyState >= 1) return next();
  try {
    await mongoose.connect(env.MONGO_URI, {
      serverSelectionTimeoutMS: 30000,
    });
    next();
  } catch (err: any) {
    logger.error({ err: err.message }, "MongoDB connection failed");
    res.status(503).json({ success: false, message: "Database connection failed" });
  }
});

// Routes
app.use("/api/v1", v1Routes);
app.use("/api", activityRoutes);
app.use("/api", loanRoutes);
app.use("/api/auth", userloginroutes );
app.use("/api/verify", verifyRoutes );

app.use("/api", apiNotFound);
app.use(errorHandler);

export default app;
