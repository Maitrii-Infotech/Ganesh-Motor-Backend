import dotenv from "dotenv";

dotenv.config();

// Fail fast at boot instead of silently running with an empty DB URI or a
// guessable JWT secret.
const REQUIRED = ["MONGO_URI", "JWT_SECRET"] as const;

const missing = REQUIRED.filter((key) => !process.env[key]?.trim());
if (missing.length) {
  throw new Error(
    `Missing required environment variable(s): ${missing.join(", ")}. ` +
      "Set them in .env before starting the server."
  );
}

if ((process.env.JWT_SECRET as string).length < 32) {
  console.warn(
    "[security] JWT_SECRET is shorter than 32 characters; use a long random value in production."
  );
}

export const env = {
  MONGO_URI: process.env.MONGO_URI as string,
  JWT_SECRET: process.env.JWT_SECRET as string,
  JWT_EXPIRES_IN: process.env.JWT_EXPIRES_IN?.trim() || "7d",
};
