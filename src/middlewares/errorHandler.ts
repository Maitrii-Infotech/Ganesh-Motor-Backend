import type { NextFunction, Request, Response } from "express";
import multer from "multer";
import { logger } from "../lib/logger";

// Unknown /api paths get JSON, not Express's HTML "Cannot GET" page.
export const apiNotFound = (req: Request, res: Response) => {
  res.status(404).json({ success: false, message: `No API route for ${req.method} ${req.originalUrl}` });
};

// Last stop for anything a route threw or passed to next(err). Express 5 also
// routes rejected async handlers here. Clients get a short message and the
// request id; details stay in the log.
export const errorHandler = (err: any, req: Request, res: Response, _next: NextFunction) => {
  let status = 500;
  let message = "Internal server error";

  if (err instanceof multer.MulterError) {
    status = 400;
    message = err.code === "LIMIT_FILE_SIZE" ? "File is too large (max 10 MB)." : err.message;
  } else if (err?.type === "entity.parse.failed") {
    status = 400;
    message = "Request body is not valid JSON.";
  } else if (err?.type === "entity.too.large") {
    status = 413;
    message = "Request body is too large.";
  } else if (Number.isInteger(err?.status) && err.status >= 400 && err.status < 500) {
    status = err.status;
    message = err.expose && err.message ? err.message : message;
  }

  if (status >= 500) logger.error({ err }, "Unhandled request error");
  else logger.warn({ err: err?.message }, "Request rejected");

  if (res.headersSent) return;
  res.status(status).json({
    success: false,
    message,
    requestId: (req as any).id,
  });
};
