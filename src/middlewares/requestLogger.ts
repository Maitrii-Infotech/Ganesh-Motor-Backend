import { randomUUID } from "crypto";
import type { NextFunction, Request, Response } from "express";
import pinoHttp from "pino-http";
import { logger, requestContext } from "../lib/logger";

const ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

// Gives each request an id (reuses a sane incoming X-Request-Id from nginx),
// echoes it back in the response header, and logs one line per request with
// status and duration. Health checks are not logged.
const httpLogger = pinoHttp({
  logger,
  genReqId: (req, res) => {
    const incoming = req.headers["x-request-id"];
    const id = typeof incoming === "string" && ID_PATTERN.test(incoming) ? incoming : randomUUID();
    res.setHeader("X-Request-Id", id);
    return id;
  },
  autoLogging: { ignore: (req) => req.url === "/health" || req.url === "/ready" },
  customLogLevel: (_req, res, err) =>
    err || res.statusCode >= 500 ? "error" : res.statusCode >= 400 ? "warn" : "info",
  serializers: {
    req: (req) => ({ method: req.method, url: req.url }),
    res: (res) => ({ statusCode: res.statusCode }),
  },
});

export const requestLogger = (req: Request, res: Response, next: NextFunction) => {
  httpLogger(req, res);
  requestContext.run({ reqId: String(req.id) }, next);
};
