import { test } from "node:test";
import assert from "node:assert/strict";
import { addIstMonths, isYmd, istDayEnd, istDayStart, istYmd } from "./dates";

test("IST day bounds cover installments stored at IST midnight", () => {
  assert.equal(istDayStart("2026-11-08").toISOString(), "2026-11-07T18:30:00.000Z");
  assert.equal(istDayEnd("2026-11-08").toISOString(), "2026-11-08T18:29:59.999Z");
  // An EMI due 8 Nov (stored 18:30 UTC on the 7th) is inside the 8th.
  const due = new Date("2026-11-07T18:30:00.000Z");
  assert.ok(due >= istDayStart("2026-11-08") && due <= istDayEnd("2026-11-08"));
  // Older rows stored at UTC midnight are inside the same IST day too.
  const utcMidnight = new Date("2026-11-08T00:00:00.000Z");
  assert.ok(utcMidnight >= istDayStart("2026-11-08") && utcMidnight <= istDayEnd("2026-11-08"));
});

test("istYmd names the IST calendar day", () => {
  assert.equal(istYmd(new Date("2026-11-07T18:30:00.000Z")), "2026-11-08");
  assert.equal(istYmd(new Date("2026-11-08T00:00:00.000Z")), "2026-11-08");
});

test("isYmd rejects impossible dates", () => {
  assert.ok(isYmd("2026-02-28"));
  assert.ok(!isYmd("2026-02-30"));
  assert.ok(!isYmd("08/11/2026"));
  assert.ok(!isYmd(""));
});

test("addIstMonths keeps the day and clamps to month end", () => {
  const start = istDayStart("2026-01-31");
  assert.equal(istYmd(addIstMonths(start, 0)), "2026-01-31");
  assert.equal(istYmd(addIstMonths(start, 1)), "2026-02-28");
  assert.equal(istYmd(addIstMonths(start, 2)), "2026-03-31");
  assert.equal(istYmd(addIstMonths(istDayStart("2026-11-05"), 3)), "2027-02-05");
});
