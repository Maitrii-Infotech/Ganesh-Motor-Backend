import { LoanSchedule } from "../models/LoanSchedule";
import { CaseActivityEntry, emiLabel, logCaseActivities } from "./caseActivity";
import { refreshLoanStats } from "./loanStats";

// Single source of truth for moving money between a loan's ledger balance
// and its installments. Every path that settles or reverts EMIs (payment
// entry, NACH upload, bulk ledger upload, transfers, transaction edit/delete,
// the daily job) goes through sweepLedger / rollbackEmis.
//
// The arithmetic lives in the pure functions below so it can be unit tested
// without a database.

export interface LoanBalances {
  ledgerBalance: number;
  principalOutstands: number;
  futureUnearnedInterest: number;
}

export interface InstallmentAmounts {
  emi?: number | null;
  interestAmt?: number | null;
  principalReduction?: number | null;
}

/**
 * How many installments, oldest first, the ledger balance can pay in full.
 * Stops at the first one it can't cover: a later EMI is never paid ahead of
 * an older one.
 */
export const countSettleable = (
  ledgerBalance: number,
  dueOldestFirst: InstallmentAmounts[]
): number => {
  let balance = ledgerBalance;
  let count = 0;
  for (const installment of dueOldestFirst) {
    const emi = installment.emi ?? 0;
    if (balance < emi) break;
    balance -= emi;
    count++;
  }
  return count;
};

/** Balances after paying one installment from the ledger. Never below zero outstanding. */
export const applyEmi = (b: LoanBalances, s: InstallmentAmounts): LoanBalances => ({
  ledgerBalance: b.ledgerBalance - (s.emi ?? 0),
  principalOutstands: Math.max(0, b.principalOutstands - (s.principalReduction ?? 0)),
  futureUnearnedInterest: Math.max(0, b.futureUnearnedInterest - (s.interestAmt ?? 0)),
});

/**
 * Which paid installments (indexes into the newest-first list) to revert so
 * that `amount` is given back: each one reverted must be fully covered by
 * what is left of the amount.
 */
export const selectRollback = (
  amount: number,
  paidNewestFirst: InstallmentAmounts[]
): number[] => {
  let remaining = amount;
  const selected: number[] = [];
  for (let i = 0; i < paidNewestFirst.length; i++) {
    if (remaining <= 0) break;
    const emi = paidNewestFirst[i].emi ?? 0;
    if (remaining >= emi) {
      selected.push(i);
      remaining -= emi;
    }
  }
  return selected;
};

/** Balances after reverting one paid installment back to the ledger. */
export const revertEmi = (b: LoanBalances, s: InstallmentAmounts): LoanBalances => ({
  ledgerBalance: b.ledgerBalance + (s.emi ?? 0),
  principalOutstands: b.principalOutstands + (s.principalReduction ?? 0),
  futureUnearnedInterest: b.futureUnearnedInterest + (s.interestAmt ?? 0),
});

export const endOfToday = () => {
  const d = new Date();
  d.setHours(23, 59, 59, 999);
  return d;
};

// ---- persistence ----------------------------------------------------------

const balancesOf = (loan: any): LoanBalances => ({
  ledgerBalance: loan.ledgerBalance ?? 0,
  principalOutstands: loan.principalOutstands ?? 0,
  futureUnearnedInterest: loan.futureUnearnedInterest ?? 0,
});

const assignBalances = (loan: any, b: LoanBalances) => {
  loan.ledgerBalance = b.ledgerBalance;
  loan.principalOutstands = b.principalOutstands;
  loan.futureUnearnedInterest = b.futureUnearnedInterest;
};

/**
 * Pays the loan's Due installments (oldest first) out of its ledger balance,
 * logs each on the case timeline, and saves the loan. Returns how many EMIs
 * were settled. Call inside runInTransaction.
 */
export const sweepLedger = async (loan: any, source: string): Promise<number> => {
  const due = await LoanSchedule.find({
    caseNo: loan.caseNo,
    status: "Due",
    voucherDate: { $lte: endOfToday() },
  }).sort({ voucherDate: 1 });

  const toSettle = due.slice(0, countSettleable(loan.ledgerBalance ?? 0, due));
  const activity: CaseActivityEntry[] = [];

  for (const schedule of toSettle) {
    const emi = schedule.emi ?? 0;
    assignBalances(loan, applyEmi(balancesOf(loan), schedule));
    schedule.status = "Paid";
    schedule.paidAmount = emi;
    activity.push({
      caseNo: loan.caseNo,
      type: "emi_paid",
      message: `${emiLabel(schedule)} (₹${emi}) marked Paid from ledger balance — ${source}`,
    });
  }

  if (toSettle.length) await LoanSchedule.bulkSave(toSettle);
  await loan.save();
  await logCaseActivities(activity);
  if (toSettle.length) await refreshLoanStats([loan.caseNo]);
  return toSettle.length;
};

/**
 * Reverts paid installments (newest first) worth up to `amount` back to Due,
 * returning their EMIs to the ledger balance, and saves the loan. Call inside
 * runInTransaction.
 */
export const rollbackEmis = async (loan: any, amount: number): Promise<number> => {
  const paid = await LoanSchedule.find({ caseNo: loan.caseNo, status: "Paid" }).sort({
    voucherDate: -1,
  });

  const toRevert = selectRollback(amount, paid).map((i) => paid[i]);
  const activity: CaseActivityEntry[] = [];

  for (const schedule of toRevert) {
    const emi = schedule.emi ?? 0;
    assignBalances(loan, revertEmi(balancesOf(loan), schedule));
    schedule.status = "Due";
    schedule.paidAmount = 0;
    activity.push({
      caseNo: loan.caseNo,
      type: "emi_reverted",
      message: `${emiLabel(schedule)} (₹${emi}) reverted from Paid to Due — amount returned to ledger`,
    });
  }

  if (toRevert.length) await LoanSchedule.bulkSave(toRevert);
  await loan.save();
  await logCaseActivities(activity);
  if (toRevert.length) await refreshLoanStats([loan.caseNo]);
  return toRevert.length;
};
