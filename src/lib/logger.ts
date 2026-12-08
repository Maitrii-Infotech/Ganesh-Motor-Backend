import pino from "pino";
import { AsyncLocalStorage } from "async_hooks";
import { env, isProd } from "../config/env";

// Carries the current request id so every log line written while handling a
// request (controllers, services, ledger engine) can be traced back to it.
export const requestContext = new AsyncLocalStorage<{ reqId: string }>();

// pino-pretty is a dev dependency: use it only when installed and not in production.
const canPrettyPrint = (() => {
  if (isProd) return false;
  try {
    require.resolve("pino-pretty");
    return true;
  } catch {
    return false;
  }
})();

// JSON lines in production (pm2 logs / any log shipper); readable output in dev.
export const logger = pino({
  level: env.LOG_LEVEL,
  base: { service: "ganesh-motor-backend" },
  redact: {
    paths: ["req.headers.authorization", "req.headers.cookie", "password", "*.password"],
    censor: "[redacted]",
  },
  mixin: () => requestContext.getStore() ?? {},
  ...(!canPrettyPrint
    ? {}
    : { transport: { target: "pino-pretty", options: { translateTime: "SYS:HH:MM:ss", ignore: "pid,hostname,service", singleLine: true } } }),
});
