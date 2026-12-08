import dotenv from "dotenv";
import { z } from "zod";

dotenv.config();

// All settings the server reads, checked once at boot. A missing or malformed
// value stops startup with one clear message instead of failing later.
// Blank values (e.g. an unset GitHub secret written as `PORT=`) count as
// missing, so their defaults apply, as before.
const blankToUndefined = (v: unknown) => (typeof v === "string" && v.trim() === "" ? undefined : v);
const opt = <T extends z.ZodTypeAny>(schema: T) => z.preprocess(blankToUndefined, schema);

const EnvSchema = z.object({
  NODE_ENV: opt(z.string().trim().default("development")),
  PORT: opt(z.coerce.number().int().min(1).max(65535).default(6000)),
  MONGO_URI: opt(z.string({ required_error: "is required" }).trim()),
  JWT_SECRET: opt(z.string({ required_error: "is required" }).trim()),
  JWT_EXPIRES_IN: opt(z.string().trim().default("7d")),
  LOG_LEVEL: opt(z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info")),
});

const parsed = EnvSchema.safeParse(process.env);
if (!parsed.success) {
  const problems = parsed.error.issues
    .map((i) => `${i.path.join(".")} ${i.message}`)
    .join("; ");
  throw new Error(`Invalid environment: ${problems}. Fix .env before starting the server.`);
}

export const env = parsed.data;
export const isProd = env.NODE_ENV === "production";

if (env.JWT_SECRET.length < 32) {
  // eslint-disable-next-line no-console -- logger depends on env; warn directly
  console.warn(
    "[security] JWT_SECRET is shorter than 32 characters; use a long random value in production."
  );
}
