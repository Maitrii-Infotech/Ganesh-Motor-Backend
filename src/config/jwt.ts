// The JWT signing secret. There is deliberately no fallback value: with a
// hard-coded default, any deployment that forgot to set JWT_SECRET would
// accept tokens anyone can forge. Without it, logins and API calls fail
// loudly instead.
export const getJwtSecret = (): string => {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new Error("JWT_SECRET is not set");
  }
  return secret;
};
