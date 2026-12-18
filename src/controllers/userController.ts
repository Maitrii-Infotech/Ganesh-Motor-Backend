import { logger } from "../lib/logger";
import { Request, Response } from "express";
import jwt from "jsonwebtoken";
import { User } from "../models/userModel";
import { getJwtSecret } from "../config/jwt";
import { logSystemActivity } from "../services/caseActivity";
import { runAsActor } from "../lib/requestContext";

// There is deliberately no public sign-up endpoint: anyone who can create an
// account can read every loan. Create users on the server with
// `npm run register-user` (src/scripts/registerUser.ts).

export const loginUser = async (req: Request, res: Response) => {
  try {
    const { email, password } = req.body ?? {};
    if (typeof email !== "string" || typeof password !== "string" || !email || !password) {
      res.status(400).json({ message: "Invalid email or password" });
      return;
    }

    // Strings only: an object like { "$ne": null } would otherwise be run
    // as a MongoDB query operator.
    const user = await User.findOne({ email });
    if (!user) {
       res.status(400).json({ message: "Invalid email or password" });
       return
    }

    // Check password
    const isPasswordValid = await user.comparePassword(password);
    if (!isPasswordValid) {
       res.status(400).json({ message: "Invalid email or password" });return
    }

    // Generate JWT token
    const token = jwt.sign(
      { userId: user._id, email: user.email },
      getJwtSecret(),
      { expiresIn: '7d' }
    );

    // Login is public, so there is no request actor yet: name the user here.
    await runAsActor({ userId: String(user._id), email: user.email }, () =>
      logSystemActivity("user_login", `${user.email} logged in`)
    );

    res.status(200).json({
      message: "Login successful",
      token,
      user: { name: user.name, email: user.email }
    });
  } catch (error) {
    logger.error({ err: error }, "Login error");
    res.status(500).json({ message: "Server error" });
  }
};

export const verifyPassword = async (req: Request, res: Response) => {
  try {
    const { password } = req.body;
    const token = req.headers.authorization?.split(' ')[1];

    if (!token) {
       res.status(401).json({ message: "No token provided" });return
    }
    if (!password) {
       res.status(400).json({ message: "Password is required" });return
    }

    let decoded: any;
    try {
      decoded = jwt.verify(token, getJwtSecret());
    } catch (jwtError) {
      res.status(401).json({ message: "Session expired. Please log in again." });return
    }

    const user = await User.findById(decoded.userId);

    if (!user) {
       res.status(404).json({ message: "User not found" });return
    }

    const isPasswordValid = await user.comparePassword(password);
    if (!isPasswordValid) {
       res.status(400).json({ message: "Incorrect password" });return
    }

    res.status(200).json({ message: "Password verified successfully" });
  } catch (error) {
    logger.error({ err: error }, "Password verification error");
    res.status(500).json({ message: "Server error" });
  }
};

const MIN_PASSWORD_LENGTH = 8;

// POST /api/auth/change-password
// Header: Authorization: Bearer <token>
// Body:   { currentPassword, newPassword }
export const changePassword = async (req: Request, res: Response) => {
  try {
    const token = req.headers.authorization?.split(" ")[1];
    if (!token) {
      res.status(401).json({ message: "No token provided" });
      return;
    }

    let decoded: any;
    try {
      decoded = jwt.verify(token, getJwtSecret());
    } catch (jwtError) {
      res.status(401).json({ message: "Session expired. Please log in again." });
      return;
    }

    const { currentPassword, newPassword } = req.body ?? {};
    if (typeof currentPassword !== "string" || !currentPassword) {
      res.status(400).json({ message: "Current password is required" });
      return;
    }
    if (typeof newPassword !== "string" || newPassword.length < MIN_PASSWORD_LENGTH) {
      res.status(400).json({ message: `New password must be at least ${MIN_PASSWORD_LENGTH} characters` });
      return;
    }
    if (newPassword === currentPassword) {
      res.status(400).json({ message: "New password must be different from the current password" });
      return;
    }

    const user = await User.findById(decoded.userId);
    if (!user) {
      res.status(404).json({ message: "User not found" });
      return;
    }

    const isPasswordValid = await user.comparePassword(currentPassword);
    if (!isPasswordValid) {
      res.status(400).json({ message: "Current password is incorrect" });
      return;
    }

    // The pre-save hook in userModel hashes the new password.
    user.password = newPassword;
    await user.save();
    await logSystemActivity("password_changed", `${user.email} changed their password`);

    res.status(200).json({ message: "Password changed successfully" });
  } catch (error) {
    logger.error({ err: error }, "Change password error");
    res.status(500).json({ message: "Server error" });
  }
};
