// Business dates are Indian calendar days. Installment dates are stored as
// midnight IST (18:30 UTC the day before), so a "YYYY-MM-DD" picked in the
// UI has to be read as an IST day, not as UTC midnight: new Date("2026-11-08")
// is 05:30 IST and would leave out every EMI due on the 8th.

const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const YMD = /^(\d{4})-(\d{2})-(\d{2})$/;

/** True for a real calendar date written "YYYY-MM-DD". */
export const isYmd = (value: unknown): value is string => {
  const m = YMD.exec(String(value ?? "").trim());
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
};

/** Start of the IST day named by "YYYY-MM-DD" (or any date string Date accepts). */
export const istDayStart = (value: string): Date => {
  const m = YMD.exec(String(value).trim());
  if (!m) return new Date(value);
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) - IST_OFFSET_MS);
};

/** Last millisecond of the IST day named by "YYYY-MM-DD". */
export const istDayEnd = (value: string): Date => {
  if (!YMD.test(String(value).trim())) return new Date(value);
  return new Date(istDayStart(value).getTime() + DAY_MS - 1);
};

/** "YYYY-MM-DD" of the IST calendar day a stored date falls on. */
export const istYmd = (d: Date): string => new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);

/** Adds whole calendar months, keeping the IST day of month (clamped to month end). */
export const addIstMonths = (d: Date, months: number): Date => {
  const [y, m, day] = istYmd(d).split("-").map(Number);
  const target = new Date(Date.UTC(y, m - 1 + months, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  const ymd = `${target.getUTCFullYear()}-${String(target.getUTCMonth() + 1).padStart(2, "0")}-${String(Math.min(day, lastDay)).padStart(2, "0")}`;
  return istDayStart(ymd);
};
