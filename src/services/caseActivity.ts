import { logger } from "../lib/logger";
import CaseActivity from "../models/CaseActivity";
import { isInTransaction } from "../config/transaction";
import { currentContext } from "../lib/requestContext";
import type { Types } from "mongoose";

export interface CaseActivityEntry {
  /** null for system-wide events that belong to no single case. */
  caseNo: string | null;
  type: string;
  message: string;
  deletedCaseId?: Types.ObjectId;
}

// Writes entries to the activity timeline: the per-case "what changed and
// when" feed on the case page (distinct from CaseRemark's free-text notes)
// and, together, the global activity log of every change in the system.
// Each entry records who made it, taken from the current request (see
// lib/requestContext.ts); entries written outside a request are "system".
//
// Inside a transaction the entries commit or roll back together with the
// money change they describe, so a failure is re-thrown. Without one
// (standalone dev DB) the money change is already written, so a timeline
// failure is only logged rather than failing a request that half-succeeded.
export const logCaseActivities = async (entries: CaseActivityEntry[]) => {
  if (!entries.length) return;
  const actor = currentContext()?.actor;
  const who = actor
    ? { actorEmail: actor.email, actorId: actor.userId, source: "user" as const }
    : { source: "system" as const };
  try {
    await CaseActivity.insertMany(entries.map((e) => ({ ...e, ...who })));
  } catch (err) {
    if (isInTransaction()) throw err;
    logger.error({ err: err }, "Failed to log case activity");
  }
};

export const logCaseActivity = (caseNo: string | null, type: string, message: string) =>
  logCaseActivities([{ caseNo, type, message }]);

/** A system-wide event with no single case (settings, file uploads, logins). */
export const logSystemActivity = (type: string, message: string) => logCaseActivity(null, type, message);

// "MG005/012" -> "EMI #012", so timeline entries name the installment.
export const emiLabel = (schedule: { voucherId?: string | null }) => {
  const no = String(schedule?.voucherId ?? "").split("/")[1];
  return no ? `EMI #${no}` : "EMI";
};
