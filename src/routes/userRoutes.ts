import express from "express";
import { changePassword, loginUser } from "../controllers/userController";
import { rateLimit } from "../middlewares/rateLimit";


const router = express.Router();

// No public /register route: users are created on the server with
// `npm run register-user`.

// POST /api/auth/login
router.post(
  "/login",
  rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    message: "Too many login attempts. Please try again in a few minutes.",
  }),
  loginUser
);

// POST /api/auth/change-password  (Authorization: Bearer <token>)
router.post("/change-password", changePassword);



export default router;
