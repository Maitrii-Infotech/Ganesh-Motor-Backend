import { Loan } from "../models/loanModel";
import { LoanSchedule } from "../models/LoanSchedule";
import Transaction from "../models/Transaction";
import CaseRemark from "../models/CaseRemark";
import CaseActivity from "../models/CaseActivity";
import { DeletedCase } from "../models/DeletedCase";
import { runInTransaction } from "../config/transaction";
import { currentActor } from "../lib/requestContext";
import { logCaseActivities } from "./caseActivity";

export class CaseDeleteError extends Error {
  constructor(message: string, readonly status: 404 | 409) {
    super(message);
  }
}

export interface CaseDeleteResult {
  caseNo: string;
  archiveId: string;
  removed: { schedules: number; transactions: number; remarks: number };
}

const inr = (n: unknown) => `₹${Number(n ?? 0).toLocaleString("en-IN")}`;

// Removes a case and everything stored under it (EMI schedule, payments,
// remarks) in one transaction. A full copy goes to the DeletedCase
// collection first so the case can be restored by hand. Timeline entries are
// kept, tagged with that copy's id, so the global activity log still shows
// the case's history and a later case reusing the number starts clean.
const deleteCaseImpl = async (caseNo: string, reason: string): Promise<CaseDeleteResult> => {
  const loan = await Loan.findOne({ caseNo }).lean();
  if (!loan) throw new CaseDeleteError(`Case ${caseNo} not found.`, 404);

  // A ledger transfer moved money between this case and another. Deleting
  // one side would leave the other case's ledger pointing at nothing, so
  // those transfers have to be removed first (which reverses them).
  const transfers = await Transaction.find(
    {
      $or: [
        { caseNo, linkedCaseNo: { $nin: [null, ""] } },
        { linkedCaseNo: caseNo, caseNo: { $ne: caseNo } },
      ],
    },
    { caseNo: 1, linkedCaseNo: 1 }
  ).lean();
  if (transfers.length) {
    const others = [
      ...new Set(transfers.map((t) => (t.caseNo === caseNo ? t.linkedCaseNo : t.caseNo)).filter(Boolean)),
    ];
    throw new CaseDeleteError(
      `Case ${caseNo} has ledger transfers with ${others.join(", ")}. Delete those transfers first, then delete the case.`,
      409
    );
  }

  const scheduleFilter = { $or: [{ caseNo }, { _id: { $in: loan.loanScheduleIds ?? [] } }] };
  const transactionFilter = { $or: [{ caseNo }, { _id: { $in: loan.transactions ?? [] } }] };
  const [schedules, transactions, remarks] = await Promise.all([
    LoanSchedule.find(scheduleFilter).lean(),
    Transaction.find(transactionFilter).lean(),
    CaseRemark.find({ caseNo }).lean(),
  ]);

  const actor = currentActor();
  const [archive] = await DeletedCase.create([
    {
      caseNo,
      name: loan.name,
      reason,
      deletedByEmail: actor?.email,
      deletedById: actor?.userId,
      loan,
      schedules,
      transactions,
      remarks,
    },
  ]);

  await LoanSchedule.deleteMany(scheduleFilter);
  await Transaction.deleteMany(transactionFilter);
  await CaseRemark.deleteMany({ caseNo });
  await Loan.deleteOne({ _id: loan._id });

  await CaseActivity.updateMany(
    { caseNo, deletedCaseId: { $exists: false } },
    { $set: { deletedCaseId: archive._id } }
  );
  await logCaseActivities([
    {
      caseNo,
      type: "case_deleted",
      deletedCaseId: archive._id,
      message:
        `Case deleted — ${loan.name}, loan ${inr(loan.loanAmount)}, ledger ${inr(loan.ledgerBalance)}; ` +
        `removed ${schedules.length} EMI row(s), ${transactions.length} transaction(s), ${remarks.length} remark(s) — Reason: ${reason}`,
    },
  ]);

  return {
    caseNo,
    archiveId: String(archive._id),
    removed: { schedules: schedules.length, transactions: transactions.length, remarks: remarks.length },
  };
};

export const deleteCase = (caseNo: string, reason: string) => runInTransaction(() => deleteCaseImpl(caseNo, reason));
