import { NextFunction, Request, Response } from "express";

// Minimal in-memory fixed-window limiter, keyed by client IP. Good enough for
// a single backend process; move to a shared store if the API is ever
// scaled horizontally.
export const rateLimit = ({
  windowMs,
  max,
  message,
}: {
  windowMs: number;
  max: number;
  message: string;
}) => {
  const hits = new Map<string, { count: number; resetAt: number }>();

  // Drop expired entries so the map can't grow without bound.
  setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits) if (entry.resetAt <= now) hits.delete(key);
  }, windowMs).unref();

  return (req: Request, res: Response, next: NextFunction) => {
    const key = req.ip || req.socket.remoteAddress || "unknown";
    const now = Date.now();
    const entry = hits.get(key);

    if (!entry || entry.resetAt <= now) {
      hits.set(key, { count: 1, resetAt: now + windowMs });
      next();
      return;
    }

    entry.count += 1;
    if (entry.count > max) {
      res.setHeader("Retry-After", Math.ceil((entry.resetAt - now) / 1000));
      res.status(429).json({ success: false, message });
      return;
    }
    next();
  };
};
