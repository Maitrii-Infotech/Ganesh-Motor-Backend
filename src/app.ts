import { env } from "./config/env";
import express from "express";
import mongoose from "mongoose";
import compression from "compression";
import loanRoutes from "./routes/loanRoutes";
import v1Routes from "./v1/routes";
import userloginroutes from "./routes/userRoutes"
import verifyRoutes from "./routes/verifyRoutes"
import cors from "cors";
import { requireAuth } from "./middlewares/requireAuth";
const app = express();

// Behind one reverse proxy (nginx on the VPS): makes req.ip the client's
// address for login rate limiting.
app.set("trust proxy", 1);
app.disable("x-powered-by");

// Middleware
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

// Every /api route needs a login token except POST /api/auth/login.
// Runs before the DB step so anonymous requests never reach the database.
app.use("/api", requireAuth);

// Ensure DB connected before every API request
app.use("/api", async (_req: any, res: any, next: any) => {
  if (mongoose.connection.readyState >= 1) return next();
  try {
    await mongoose.connect(env.MONGO_URI, {
      serverSelectionTimeoutMS: 30000,
    });
    next();
  } catch (err: any) {
    console.error("MongoDB connection failed:", err.message);
    res.status(503).json({ success: false, message: "Database connection failed" });
  }
});

// Routes
app.use("/api/v1", v1Routes);
app.use("/api", loanRoutes);
app.use("/api/auth", userloginroutes );
app.use("/api/verify", verifyRoutes );

export default app;
