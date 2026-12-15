import { Loan } from "../models/loanModel";
import { LoanSchedule } from "../models/LoanSchedule";
import { logCaseActivities, type CaseActivityEntry } from "./caseActivity";

// Per-loan figures derived from its installments, stored on the Loan so that
// list screens are one indexed query instead of grouping every installment in
// the database on each request. Refreshed by every operation that changes
// installments (ledgerEngine, create, foreclose/unforeclose, case edit) and by
// the daily job, which also covers installments falling due by date.

export const LIFECYCLE_STATUSES = ["ACTIVE", "MATURED_OVERDUE", "CLOSED", "FORECLOSED"] as const;
export type LifecycleStatus = (typeof LIFECYCLE_STATUSES)[number];

/**
 * Which list a loan belongs in:
 * - FORECLOSED: closed out early (loan.status "foreclosed").
 * - CLOSED: every installment Paid.
 * - ACTIVE: still has future (Pending) installments.
 * - MATURED_OVERDUE: tenure over (nothing Pending) but EMIs still Due.
 * Anything else (e.g. no installments) belongs in no list: null.
 */
export const deriveLifecycle = (
  loanStatus: string | undefined,
  installmentStatuses: string[]
): LifecycleStatus | null => {
  if (loanStatus === "foreclosed") return "FORECLOSED";
  const set = new Set(installmentStatuses);
  if (set.size === 1 && set.has("Paid")) return "CLOSED";
  if (set.has("Pending")) return "ACTIVE";
  if (set.has("Due")) return "MATURED_OVERDUE";
  return null;
};

interface ScheduleStats {
  _id: string;
  statuses: string[];
  emiAmount: number;
  dueCount: number;
  dueAmount: number;
  paidCount: number;
  nextDueDate: Date | null;
}

/** Recomputes stored stats for the given cases, or for every loan when omitted. */
export const refreshLoanStats = async (caseNos?: string[]) => {
  if (caseNos && caseNos.length === 0) return;
  const match = caseNos ? { caseNo: { $in: caseNos } } : {};

  const [stats, loans] = await Promise.all([
    LoanSchedule.aggregate<ScheduleStats>([
      { $match: match },
      {
        $group: {
          _id: "$caseNo",
          statuses: { $addToSet: "$status" },
          emiAmount: { $first: "$emi" },
          dueCount: { $sum: { $cond: [{ $eq: ["$status", "Due"] }, 1, 0] } },
          dueAmount: { $sum: { $cond: [{ $eq: ["$status", "Due"] }, "$emi", 0] } },
          paidCount: { $sum: { $cond: [{ $eq: ["$status", "Paid"] }, 1, 0] } },
          nextDueDate: {
            $min: { $cond: [{ $in: ["$status", ["Due", "Pending"]] }, "$voucherDate", null] },
          },
        },
      },
    ]),
    Loan.find(match, { caseNo: 1, status: 1, lifecycleStatus: 1 }).lean(),
  ]);

  const byCase = new Map(stats.map((s) => [s._id, s]));
  const now = new Date();
  const moves: CaseActivityEntry[] = [];
  const ops = loans.map((loan) => {
    const s = byCase.get(loan.caseNo);
    const lifecycleStatus = deriveLifecycle(loan.status, s?.statuses ?? []);
    const move = lifecycleMove(loan.lifecycleStatus, lifecycleStatus, s?.dueCount ?? 0);
    if (move) moves.push({ caseNo: loan.caseNo, ...move });
    return {
      updateOne: {
        filter: { _id: loan._id },
        update: {
          $set: {
            lifecycleStatus,
            emiAmount: s?.emiAmount ?? 0,
            dueCount: s?.dueCount ?? 0,
            dueAmount: s?.dueAmount ?? 0,
            paidCount: s?.paidCount ?? 0,
            nextDueDate: s?.nextDueDate ?? null,
            statsUpdatedAt: now,
          },
        },
      },
    };
  });
  if (ops.length) await Loan.bulkWrite(ops, { ordered: false });
  await logCaseActivities(moves);
};

/**
 * Timeline entry for a case moving between lists, or null. Foreclosure and
 * its reversal log their own entries, and a case's first stats fill (no
 * previous status) is not a move.
 */
export const lifecycleMove = (
  from: string | null | undefined,
  to: LifecycleStatus | null,
  dueCount: number
): { type: string; message: string } | null => {
  if (!from || !to || from === to || from === "FORECLOSED" || to === "FORECLOSED") return null;
  if (to === "CLOSED") return { type: "case_closed", message: "Case closed — all EMIs paid" };
  const emis = `${dueCount} EMI${dueCount === 1 ? "" : "s"}`;
  if (from === "CLOSED") {
    return { type: "case_reopened", message: to === "ACTIVE" ? "Case reopened" : `Case reopened — ${emis} due again` };
  }
  if (to === "MATURED_OVERDUE") {
    return {
      type: "case_matured_overdue",
      message: `Tenure ended with ${emis} still due`,
    };
  }
  return { type: "case_reopened", message: "Case active again" };
};

// First read after a deploy: fill stats if any loan has never had them.
let ensured: Promise<void> | null = null;
export const ensureLoanStats = (): Promise<void> => {
  if (!ensured) {
    ensured = (async () => {
      if (await Loan.exists({ statsUpdatedAt: { $exists: false } })) {
        await refreshLoanStats();
      }
    })().catch((err) => {
      ensured = null;
      throw err;
    });
  }
  return ensured;
};
