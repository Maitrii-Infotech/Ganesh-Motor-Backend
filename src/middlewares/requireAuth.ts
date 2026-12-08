import { logger } from "../lib/logger";
import { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { getJwtSecret } from "../config/jwt";

// Paths under /api that work without a login token.
const PUBLIC_API_PATHS = new Set(["/auth/login"]);

// Mounted on /api: every request needs `Authorization: Bearer <token>` from
// POST /api/auth/login, except the paths above.
export const requireAuth = (req: Request, res: Response, next: NextFunction) => {
  if (PUBLIC_API_PATHS.has(req.path.replace(/\/+$/, ""))) return next();

  const header = req.headers.authorization;
  const token = header?.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token) {
    res.status(401).json({ message: "Please log in to continue." });
    return;
  }

  let secret: string;
  try {
    secret = getJwtSecret();
  } catch (err: any) {
    logger.error({ err: err.message }, "Auth check failed");
    res.status(500).json({ message: "Server error" });
    return;
  }

  try {
    (req as any).user = jwt.verify(token, secret);
    next();
  } catch {
    res.status(401).json({ message: "Session expired. Please log in again." });
  }
};
