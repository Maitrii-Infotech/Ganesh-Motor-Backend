import { Request, Response } from "express";
import jwt from "jsonwebtoken";
import { User } from "../models/userModel";

export const registerUser = async (req: Request, res: Response) => {
  try {
    const { name, email, password } = req.body;

    // Check if user already exists
    const existingUser = await User.findOne({ email });
    if (existingUser) {
       res.status(400).json({ message: "User already exists" });return
    }

    // Create new user
    const user = new User({ name, email, password });
    await user.save();

    res.status(201).json({ message: "User registered successfully", user: { name: user.name, email: user.email } });
  } catch (error) {
    console.error("Registration error:", error);
    res.status(500).json({ message: "Server error" });
  }
};

export const loginUser = async (req: Request, res: Response) => {
  try {
    const { email, password } = req.body;

    // Check if user exists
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
      process.env.JWT_SECRET || 'fallback_secret',
      { expiresIn: '7d' }
    );

    res.status(200).json({
      message: "Login successful",
      token,
      user: { name: user.name, email: user.email }
    });
  } catch (error) {
    console.error("Login error:", error);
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
      decoded = jwt.verify(token, process.env.JWT_SECRET || 'fallback_secret');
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
    console.error("Password verification error:", error);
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
      decoded = jwt.verify(token, process.env.JWT_SECRET || "fallback_secret");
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

    res.status(200).json({ message: "Password changed successfully" });
  } catch (error) {
    console.error("Change password error:", error);
    res.status(500).json({ message: "Server error" });
  }
};
