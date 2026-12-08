import { Loan } from "../models/loanModel";
import { LoanSchedule } from "../models/LoanSchedule";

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
    Loan.find(match, { caseNo: 1, status: 1 }).lean(),
  ]);

  const byCase = new Map(stats.map((s) => [s._id, s]));
  const now = new Date();
  const ops = loans.map((loan) => {
    const s = byCase.get(loan.caseNo);
    return {
      updateOne: {
        filter: { _id: loan._id },
        update: {
          $set: {
            lifecycleStatus: deriveLifecycle(loan.status, s?.statuses ?? []),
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
