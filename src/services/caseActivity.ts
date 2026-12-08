import { logger } from "../lib/logger";
import CaseActivity from "../models/CaseActivity";
import { isInTransaction } from "../config/transaction";

export interface CaseActivityEntry {
  caseNo: string;
  type: string;
  message: string;
}

// Writes entries to a case's activity timeline (the "what changed and when"
// feed on the case page, distinct from CaseRemark's free-text notes).
//
// Inside a transaction the entries commit or roll back together with the
// money change they describe, so a failure is re-thrown. Without one
// (standalone dev DB) the money change is already written, so a timeline
// failure is only logged rather than failing a request that half-succeeded.
export const logCaseActivities = async (entries: CaseActivityEntry[]) => {
  if (!entries.length) return;
  try {
    await CaseActivity.insertMany(entries);
  } catch (err) {
    if (isInTransaction()) throw err;
    logger.error({ err: err }, "Failed to log case activity");
  }
};

export const logCaseActivity = (caseNo: string, type: string, message: string) =>
  logCaseActivities([{ caseNo, type, message }]);

// "MG005/012" -> "EMI #012", so timeline entries name the installment.
export const emiLabel = (schedule: { voucherId?: string | null }) => {
  const no = String(schedule?.voucherId ?? "").split("/")[1];
  return no ? `EMI #${no}` : "EMI";
};
