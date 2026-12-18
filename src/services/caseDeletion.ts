import { Loan } from "../models/loanModel";
import { LoanSchedule } from "../models/LoanSchedule";
import Transaction from "../models/Transaction";
import CaseRemark from "../models/CaseRemark";
import CaseActivity from "../models/CaseActivity";
import { DeletedCase } from "../models/DeletedCase";
import { runInTransaction } from "../config/transaction";
import { currentActor } from "../lib/requestContext";
import { logCaseActivities } from "./caseActivity";
import { refreshLoanStats } from "./loanStats";
import { Types } from "mongoose";

export class CaseDeleteError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409) {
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

export interface CaseRestoreResult {
  caseNo: string;
  restored: { schedules: number; transactions: number; remarks: number };
}

// Puts a deleted case back exactly as it was stored at deletion: the loan,
// EMI schedule, transactions and remarks, with their original ids. Its old
// timeline entries become visible on the case page again. EMIs that fell due
// while it was deleted are picked up by the stats refresh here and by the
// daily job. Each archive restores once; the archive itself is kept.
const restoreCaseImpl = async (archiveId: string): Promise<CaseRestoreResult> => {
  if (!Types.ObjectId.isValid(archiveId)) throw new CaseDeleteError("Deleted case not found.", 404);
  const archive = await DeletedCase.findById(archiveId).lean();
  if (!archive) throw new CaseDeleteError("Deleted case not found.", 404);
  if (archive.restoredAt) {
    throw new CaseDeleteError(`Case ${archive.caseNo} was already restored.`, 409);
  }

  const { caseNo } = archive;
  if (await Loan.exists({ caseNo })) {
    throw new CaseDeleteError(
      `Case number ${caseNo} is in use by another case now. Change that case's number first, then restore.`,
      409
    );
  }

  const schedules = (archive.schedules ?? []) as any[];
  const transactions = (archive.transactions ?? []) as any[];
  const remarks = (archive.remarks ?? []) as any[];

  // NACH vouchers are unique: the same NACH file may have been uploaded
  // again while the case was deleted.
  const vouchers = transactions.map((t) => t.VocharId).filter(Boolean);
  if (vouchers.length) {
    const taken = await Transaction.find({ VocharId: { $in: vouchers } }, { VocharId: 1, caseNo: 1 }).lean();
    if (taken.length) {
      throw new CaseDeleteError(
        `Can't restore ${caseNo}: ${taken.length} of its NACH payment(s) exist again ` +
          `(e.g. voucher ${taken[0].VocharId}${taken[0].caseNo ? ` on ${taken[0].caseNo}` : ""}). Remove those first.`,
        409
      );
    }
  }

  await Loan.insertMany([archive.loan]);
  if (schedules.length) await LoanSchedule.insertMany(schedules);
  if (transactions.length) await Transaction.insertMany(transactions);
  if (remarks.length) await CaseRemark.insertMany(remarks);

  const actor = currentActor();
  await DeletedCase.updateOne(
    { _id: archive._id },
    { $set: { restoredAt: new Date(), restoredByEmail: actor?.email } }
  );
  await CaseActivity.updateMany({ deletedCaseId: archive._id }, { $unset: { deletedCaseId: "" } });
  await logCaseActivities([
    {
      caseNo,
      type: "case_restored",
      message:
        `Case restored — ${archive.name ?? ""}; ${schedules.length} EMI row(s), ` +
        `${transactions.length} transaction(s), ${remarks.length} remark(s) put back`,
    },
  ]);
  await refreshLoanStats([caseNo]);

  return {
    caseNo,
    restored: { schedules: schedules.length, transactions: transactions.length, remarks: remarks.length },
  };
};

export const restoreCase = (archiveId: string) => runInTransaction(() => restoreCaseImpl(archiveId));

/** Deleted cases, newest first, without the bulky copies. */
export const listDeletedCases = async (page: number, limit: number) => {
  const [rows, total] = await Promise.all([
    DeletedCase.aggregate([
      { $sort: { createdAt: -1 } },
      { $skip: (page - 1) * limit },
      { $limit: limit },
      {
        $project: {
          caseNo: 1,
          name: 1,
          reason: 1,
          deletedByEmail: 1,
          createdAt: 1,
          restoredAt: 1,
          restoredByEmail: 1,
          loanAmount: "$loan.loanAmount",
          ledgerBalance: "$loan.ledgerBalance",
          schedules: { $size: { $ifNull: ["$schedules", []] } },
          transactions: { $size: { $ifNull: ["$transactions", []] } },
          remarks: { $size: { $ifNull: ["$remarks", []] } },
        },
      },
    ]),
    DeletedCase.countDocuments(),
  ]);
  const inUse = new Set(
    (await Loan.find({ caseNo: { $in: rows.map((r) => r.caseNo) } }, { caseNo: 1 }).lean()).map((l) => l.caseNo)
  );
  return { rows: rows.map((r) => ({ ...r, caseNoInUse: !r.restoredAt && inUse.has(r.caseNo) })), total };
};
