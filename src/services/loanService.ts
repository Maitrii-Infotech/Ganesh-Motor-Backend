import { logger } from "../lib/logger";
import mongoose from "mongoose";
import { Loan, ILoan } from "../models/loanModel";
import { LoanSchedule } from "../models/LoanSchedule";
import { Parser } from "json2csv";
import { v4 as uuidv4 } from "uuid";
import Transaction from "../models/Transaction";
import CaseActivity from "../models/CaseActivity";
import CaseRemark from "../models/CaseRemark";
import { acquireJobLock, releaseJobLock } from "../models/JobLock";
import { runInTransaction } from "../config/transaction";
import { logCaseActivity } from "./caseActivity";
import { applyEmi, countSettleable, endOfToday, rollbackEmis, sweepLedger } from "./ledgerEngine";
import { addIstMonths, isYmd, istDayEnd, istDayStart, istYmd } from "../lib/dates";
import { ensureLoanStats, refreshLoanStats } from "./loanStats";

const createLoanImpl = async (loanData: ILoan): Promise<ILoan> => {
  // Older form builds sent Aadhaar as "aadharNo", which the schema
  // ("addharNo") silently dropped. Accept either spelling.
  const legacyAadhaar = (loanData as any).aadharNo;
  if (!loanData.addharNo && legacyAadhaar) loanData.addharNo = String(legacyAadhaar);

  const existing = await Loan.findOne({ caseNo: loanData.caseNo });
  if (existing) {
    throw new Error("Case number already exists");
  }
  const tempLoan = new Loan(loanData);
  const scheduleData = generateLoanSchedule(tempLoan);
  // Nothing has actually been paid yet at case creation, even if the EMI
  // start date is backdated (those installments are marked "Due", not
  // "Paid" — see generateLoanSchedule) — so the full tenure's interest is
  // still unearned and the full loan amount is still outstanding.
  const futureUnearnedInterest = scheduleData.reduce(
    (acc, item) => acc + item.interestAmt,
    0
  );
  const principalOutstands = Math.round(loanData.loanAmount);
  const loan = new Loan({
    ...loanData,
    principalOutstands,
    futureUnearnedInterest,
  });
  const savedLoan = await loan.save();
  const insertedSchedules = await LoanSchedule.insertMany(scheduleData);
  const scheduleIds = insertedSchedules.map((doc) => doc._id);
  savedLoan.loanScheduleIds = scheduleIds.map((id) => id.toString());
  await savedLoan.save();
  await logCaseActivity(savedLoan.caseNo, "case_created", `Case created (loan amount ₹${loanData.loanAmount}, tenure ${loanData.tenure})`);
  await refreshLoanStats([savedLoan.caseNo]);
  return savedLoan;
};

export const generateLoanSchedule = (loan: any) => {
  const monthlyInterestRate = loan.annualInterest / 12 / 100;
  const tenure = Number(loan.tenure);
  const emiExact =
    (loan.loanAmount *
      monthlyInterestRate *
      Math.pow(1 + monthlyInterestRate, tenure)) /
    (Math.pow(1 + monthlyInterestRate, tenure) - 1);
  const emi = Math.round(emiExact);

  // Whole-rupee schedule: interest is rounded each month, principal is
  // EMI - interest, and the balance is carried in whole rupees. The last
  // installment clears whatever balance is left, so total principal is
  // exactly the loan amount (rounding each column on its own used to leave
  // it 1 rupee over or under) and its EMI absorbs the rounding difference.
  let balance = Math.round(loan.loanAmount);
  const rows: { emi: number; interestAmt: number; principalReduction: number; principalDue: number }[] = [];
  for (let month = 1; month <= tenure; month++) {
    const interestAmt = Math.round(balance * monthlyInterestRate);
    const last = month === tenure;
    const principalReduction = last ? balance : emi - interestAmt;
    balance -= principalReduction;
    rows.push({
      emi: last ? principalReduction + interestAmt : emi,
      interestAmt,
      principalReduction,
      principalDue: balance > 0 ? balance : 0,
    });
  }

  let remainingInterest = rows.reduce((a, r) => a + r.interestAmt, 0);

  const schedule = [];
  let currentDate = new Date(loan.emiDate);

  const today = new Date();
  today.setHours(0, 0, 0, 0);

  for (let month = 1; month <= tenure; month++) {
    const r = rows[month - 1];
    remainingInterest -= r.interestAmt;

    const dueDate = new Date(
      currentDate.getFullYear(),
      currentDate.getMonth(),
      currentDate.getDate()
    );
    dueDate.setHours(0, 0, 0, 0);

    let status = "Pending";
    if (dueDate <= today) status = "Due";

    schedule.push({
      caseNo: loan.caseNo,
      voucherId: `${loan.caseNo}/${String(month).padStart(3, "0")}`,
      status,
      voucherDate: dueDate,
      emi: r.emi,

      interestAmt: r.interestAmt,
      principalReduction: r.principalReduction,
      principalDue: r.principalDue,
      futureUnearnedInterestLoanSchedule:
        remainingInterest > 0 ? remainingInterest : 0,
    });
    currentDate.setMonth(currentDate.getMonth() + 1);
  }
  return schedule;
};


/** What processUmrnFile would do with these rows, without writing. */
export const previewUmrnFile = async (rows: { caseNo: string; umrnNo: string }[]) => {
  const usable = rows.filter((r) => r.caseNo && r.umrnNo);
  const loans = await Loan.find({ caseNo: { $in: usable.map((r) => r.caseNo) } }, { caseNo: 1, name: 1, umrnNo: 1 }).lean();
  const byCase = new Map(loans.map((l) => [l.caseNo, l]));
  const set: { caseNo: string; name: string; umrnNo: string }[] = [];
  const replace: { caseNo: string; name: string; oldUmrn: string; umrnNo: string }[] = [];
  const unchanged: string[] = [];
  const notFound: string[] = [];
  for (const r of usable) {
    const loan = byCase.get(r.caseNo);
    if (!loan) notFound.push(r.caseNo);
    else if (!loan.umrnNo) set.push({ caseNo: r.caseNo, name: loan.name, umrnNo: r.umrnNo });
    else if (loan.umrnNo === r.umrnNo) unchanged.push(r.caseNo);
    else replace.push({ caseNo: r.caseNo, name: loan.name, oldUmrn: String(loan.umrnNo), umrnNo: r.umrnNo });
  }
  return { dryRun: true, totalRows: rows.length, skippedBlank: rows.length - usable.length, set, replace, unchanged, notFound };
};

export const processUmrnFile = async (
  rows: { caseNo: string; umrnNo: string }[]
) => {
  let updatedCount = 0;
  let replacedCount = 0;
  let notFound: string[] = [];

  for (const row of rows) {
    const { caseNo, umrnNo } = row;
    if (!caseNo || !umrnNo) {
      continue;
    }

    const loan = await Loan.findOne({ caseNo: String(caseNo).trim() });

    if (loan) {
      const alreadyExists = !!loan.umrnNo;

      const oldUmrn = loan.umrnNo;
      loan.umrnNo = umrnNo;
      await loan.save();
      updatedCount++;
      if (oldUmrn !== umrnNo) {
        await logCaseActivity(
          loan.caseNo,
          "umrn_updated",
          alreadyExists
            ? `UMRN changed from ${oldUmrn} to ${umrnNo} via UMRN file upload`
            : `UMRN set to ${umrnNo} via UMRN file upload`
        );
      }

      if (alreadyExists) {
        replacedCount++;
      }
    } else {
      notFound.push(caseNo);
    }
  }

  return {
    totalRows: rows.length,
    updatedCount,
    replacedCount,
    notFoundCount: notFound.length,
    notFoundCases: notFound,
  };
};
// List payloads leave out the per-loan id arrays: no list screen uses them
// and they were most of the response size.
const LIST_PROJECTION = { loanScheduleIds: 0, transactions: 0 } as const;

const loansIn = async (lifecycleStatus: string) => {
  await ensureLoanStats();
  return Loan.find({ lifecycleStatus }, LIST_PROJECTION).lean();
};

/** Loans still running: future installments remain. */
export const getAllLoans = () => loansIn("ACTIVE");

/**
 * Tenure over (no Pending installments left) but EMIs still Due: the borrower
 * stopped paying before finishing. dueCount/dueAmount are stored on the loan.
 */
export const getExpiredLoans = () => loansIn("MATURED_OVERDUE");

/** Every installment paid. */
export const getPaidLoans = () => loansIn("CLOSED");

export const getForeclosedLoans = () => loansIn("FORECLOSED");

interface LoanFilter {
  caseNo?: string;
  name?: string;
  prefix?: string;
}

// Case numbers are "<dealer prefix><digits>": MG = Ganesh Motor, MC = Chirag
// Motor, MGreen = Green Wings. A plain ^MG match would also catch every
// MGreen case, so a prefix only matches when a digit comes right after it.
export const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// Case numbers are padded inconsistently (MG14, MG014, MG0014 all occur), so
// a case-no search ignores leading zeros: "MG14" or "mg0014" find MG14,
// MG0014, MG148, ... Other text is matched from the start, escaped.
export const caseNoSearchRegex = (term: string): string => {
  const t = term.trim();
  const m = /^([A-Za-z][A-Za-z_]*)0*(\d+)$/.exec(t);
  if (m) return `^${escapeRegex(m[1])}0*${m[2]}`;
  // Digits only ("100"): match any dealer prefix, MC0100 / MG100 / MGreen0100.
  const digits = /^0*(\d+)$/.exec(t);
  if (digits) return `^[A-Za-z][A-Za-z_]*0*${digits[1]}`;
  return `^${escapeRegex(t)}`;
};

// Natural order for case numbers: MG9 < MG14 < MG00440 < MG004266.
export const CASE_NO_COLLATION = { locale: "en", numericOrdering: true } as const;

export const casePrefixQuery = (prefix: string) => ({
  $regex: `^${escapeRegex(prefix.trim())}\\d`,
  $options: "i",
});

export const filterLoans = async (filters: LoanFilter) => {
  const query: any = {};

  if (filters.caseNo) {
    // Partial match (case-insensitive); input is escaped, never run as a regex.
    query.caseNo = { $regex: caseNoSearchRegex(filters.caseNo), $options: "i" };
  }

  if (filters.name) {
    query.name = { $regex: escapeRegex(filters.name), $options: "i" };
  }

  if (filters.prefix) {
    // Combined with any case-no search rather than replacing it.
    query.$and = [{ caseNo: casePrefixQuery(filters.prefix) }];
  }

  return Loan.find(query, LIST_PROJECTION).lean();
};

interface LedgerFilter {
  status?: "pending" | "paid" | "foreclosed" | "expired";
  caseNo?: string;
  name?: string;
  prefix?: string;
}

const LEDGER_TAB_STATUS: Record<string, string> = {
  pending: "ACTIVE",
  paid: "CLOSED",
  expired: "MATURED_OVERDUE",
  foreclosed: "FORECLOSED",
};

export const getLedgerLoans = async (filters: LedgerFilter): Promise<any[]> => {
  await ensureLoanStats();

  // The Foreclosed/Expired tabs list every matching case; the others (and the
  // unfiltered view) only cases holding a positive ledger balance.
  const query: any =
    filters.status === "foreclosed" || filters.status === "expired"
      ? {}
      : { ledgerBalance: { $gt: 0 } };
  if (filters.status && LEDGER_TAB_STATUS[filters.status]) {
    query.lifecycleStatus = LEDGER_TAB_STATUS[filters.status];
  }

  if (filters.caseNo) {
    query.caseNo = { $regex: caseNoSearchRegex(filters.caseNo), $options: "i" };
  }

  if (filters.name) {
    query.name = { $regex: escapeRegex(filters.name), $options: "i" };
  }

  if (filters.prefix) {
    // Combined with any case-no search rather than replacing it.
    query.$and = [{ caseNo: casePrefixQuery(filters.prefix) }];
  }

  const loans = await Loan.find(query, LIST_PROJECTION).lean();

  // excessAmount: balance beyond what is currently Due, i.e. money sitting
  // unapplied rather than round-off leftover.
  return loans.map((loan) => {
    const ledgerBalance = loan.ledgerBalance ?? 0;
    const dueAmount = loan.dueAmount ?? 0;
    return {
      ...loan,
      emiAmount: loan.emiAmount ?? 0,
      dueAmount,
      excessAmount: Math.max(0, ledgerBalance - dueAmount),
    };
  });
};

export const generateLedgerCSV = async (
  filters: LedgerFilter
): Promise<string> => {
  const loans = await getLedgerLoans(filters);

  const formattedData = loans.map((loan) => ({
    caseNo: loan.caseNo,
    name: loan.name,
    ledgerBalance: loan.ledgerBalance ?? 0,
    emiAmount: loan.emiAmount ?? 0,
    dueAmount: loan.dueAmount ?? 0,
    excessAmount: loan.excessAmount ?? 0,
  }));

  const fields = ["caseNo", "name", "ledgerBalance", "emiAmount", "dueAmount", "excessAmount"];
  const json2csvParser = new Parser({ fields });
  return json2csvParser.parse(formattedData);
};

export const getPrincipalOutstandingForLast30Days = async (
  date: Date
): Promise<number> => {
  const endDate = new Date(date);
  endDate.setHours(0, 0, 0, 0);

  const startDate = new Date(endDate);
  startDate.setDate(endDate.getDate() - 30);

  const result = await LoanSchedule.aggregate([
    {
      $match: {
        voucherDate: {
          $gte: startDate,
          $lt: endDate,
        },
      },
    },
    { $lookup: { from: Loan.collection.name, localField: "caseNo", foreignField: "caseNo", as: "loan" } },
    { $addFields: { foreclosureDate: { $arrayElemAt: ["$loan.foreclosureDate", 0] } } },
    { $match: { $expr: notWrittenOffByForeclosure("$ROOT", "foreclosureDate") } },
    {
      $group: {
        _id: null,
        totalPrincipalDue: { $sum: "$principalDue" },
      },
    },
  ]);

  return result[0]?.totalPrincipalDue || 0;
};


// Aggregation $expr: drops installments that a foreclosure wrote off, i.e.
// Foreclosed rows dated after the foreclosure day. Rows up to and including
// that day stay (they were genuinely due before the payoff).
const notWrittenOffByForeclosure = (scheduleField: string, foreclosureDateField: string) => ({
  $not: [
    {
      $and: [
        { $eq: [`$${scheduleField}.status`, "Foreclosed"] },
        {
          $or: [
            { $eq: [{ $ifNull: [`$${foreclosureDateField}`, null] }, null] },
            { $gt: [`$${scheduleField}.voucherDate`, { $add: [`$${foreclosureDateField}`, 86399999] }] },
          ],
        },
      ],
    },
  ],
});

export const filterLoanSchedule = async (
  startDate: string,
  endDate: string,
  caseNo?: string
) => {
  const filter: { [key: string]: any } = {
    "loanSchedules.voucherDate": {
      $gte: istDayStart(startDate),
      $lte: istDayEnd(endDate),
    },
  };

  // CaseNo prefix filter (e.g., MG..., MC...)
  if (caseNo) {
    filter["caseNo"] = { $regex: caseNoSearchRegex(caseNo), $options: "i" };
  }

  const result = await Loan.aggregate([
    {
      $lookup: {
        from: "loanschedules",
        localField: "loanScheduleIds",
        foreignField: "_id",
        as: "loanSchedules",
      },
    },
    {
      // Count paid/due across ALL of the case's installments before the
      // date filter narrows loanSchedules down to just the matching one —
      // so the report can show "12 paid, 5 due" alongside the row, not
      // just the single installment that fell in the selected range.
      $addFields: {
        installmentsPaid: {
          $size: {
            $filter: {
              input: "$loanSchedules",
              cond: { $eq: ["$$this.status", "Paid"] },
            },
          },
        },
        installmentsDue: {
          $size: {
            $filter: {
              input: "$loanSchedules",
              cond: { $eq: ["$$this.status", "Due"] },
            },
          },
        },
      },
    },
    { $unwind: "$loanSchedules" },
    { $match: filter },
    { $match: { $expr: notWrittenOffByForeclosure("loanSchedules", "foreclosureDate") } },
    { $sort: { "loanSchedules.voucherDate": 1 } },
    {
      $project: {
        caseNo: 1,
        name: 1,
        address: 1,
        contactNo: 1,
        loanAmount: 1,
        tenure: 1,
        annualInterest: 1,
        startDate: 1,
        emiDate: 1,
        umrnNo: 1,
        ledgerBalance: 1,
        installmentsPaid: 1,
        installmentsDue: 1,
        "loanSchedules.voucherId": 1,
        "loanSchedules.voucherDate": 1,
        "loanSchedules.emi": 1,
        "loanSchedules.interestAmt": 1,
        "loanSchedules.principalReduction": 1,
        "loanSchedules.principalDue": 1,
        "loanSchedules.status": 1,
      },
    },
  ]);

  return result;
};

export const generateLoanCSV = async (
  startDate: string,
  endDate: string,
  caseNo?: string
): Promise<string> => {
  const matchFilter: any = {
    "loanSchedules.voucherDate": {
      $gte: istDayStart(startDate),
      $lte: istDayEnd(endDate),
    },
  };
  if (caseNo) {
    matchFilter.caseNo = { $regex: caseNoSearchRegex(caseNo), $options: "i" };
  }
  const loans = await Loan.aggregate([
    {
      $lookup: {
        from: "loanschedules",
        localField: "loanScheduleIds",
        foreignField: "_id",
        as: "loanSchedules",
      },
    },
    { $unwind: "$loanSchedules" },
    { $match: matchFilter },
    { $match: { $expr: notWrittenOffByForeclosure("loanSchedules", "foreclosureDate") } },
    {
      $project: {
        _id: 0,
        caseNo: 1,
        umrnNo: 1,
        "loanSchedules.voucherId": 1,
        "loanSchedules.voucherDate": 1,
        "loanSchedules.emi": 1,
        "loanSchedules.interestAmt": 1,
        "loanSchedules.principalReduction": 1,
        "loanSchedules.status": 1,
      },
    },
  ]);

  const formattedData = loans.map((loan) => ({
    voucherDate: new Date(loan.loanSchedules.voucherDate).toLocaleDateString(),
    caseNo: loan.caseNo,
    emiNo: loan.loanSchedules.voucherId?.split("/")[1] || "",
    emi: loan.loanSchedules.emi,
    status: loan.loanSchedules.status || "",
    interestAmount: loan.loanSchedules.interestAmt ?? 0,
    principalReduction: loan.loanSchedules.principalReduction ?? 0,
    umrnNo: loan.umrnNo || "",
    accountNo: "99998899988",
  }));

  const fields = ["voucherDate", "caseNo", "emiNo", "emi", "status", "interestAmount", "principalReduction", "umrnNo", "accountNo"];
  const json2csvParser = new Parser({ fields });
  return json2csvParser.parse(formattedData);
};

// Pays a case's Due EMIs from its ledger balance right after money lands
// (payment entry, NACH upload, bulk ledger upload, transfers). See ledgerEngine.
const applyLedgerToSchedules = async (caseNo: string, source = "payment received") => {
  const loan = await Loan.findOne({ caseNo });
  if (!loan) return;
  await sweepLedger(loan, source);
};

// getInstallmentsByCaseNo displays a NACH transaction's real payment date by
// parsing Value_Date as "DD/MM/YYYY" text. Without cellDates on the XLSX
// read, a date-formatted Excel cell comes through here as a raw serial
// number (e.g. 46101) instead — save that as-is and every row silently
// falls back to "today" on display. Normalize whatever Excel handed us
// (Date object, or already-a-string) into that expected text format.
const formatValueDate = (raw: unknown): string => {
  if (raw instanceof Date && !isNaN(raw.getTime())) {
    const day = String(raw.getDate()).padStart(2, "0");
    const month = String(raw.getMonth() + 1).padStart(2, "0");
    return `${day}/${month}/${raw.getFullYear()}`;
  }
  return String(raw ?? "");
};

// Each NACH row is its own transaction: a bad row can't leave a half-posted
// payment, and earlier rows stay posted if a later one fails.
export const processTransactionData = async (rows: any[]) => {
  const currentUploadDate = new Date();
  for (const row of rows) {
    await runInTransaction(() => processTransactionRow(row, currentUploadDate));
  }
};

const processTransactionRow = async (row: any, currentUploadDate: Date) => {
  const Status = row["Status"];
  const UMRN = row["UMRN"];
  const name = row["Beneficiary_Account_Holder_Name"];
  const amount = Number(String(row["Amount"] ?? "").replace(/,/g, ""));
  const reference = row["Transaction_Reference"];
  const VocharId = uuidv4();
  const narration = `${reference}_${name}_${UMRN}`;
  const paymentMode = row["paymentMode"]?.toString().trim() || "NACH";
  const valueDate = formatValueDate(row["Value_Date"]);
  const caseNo = reference;

  const transaction = {
    UMRN,
    Beneficiary_Account_Holder_Name: name,
    amount,
    Transaction_Reference: reference,
    VocharId,
    narration,
    paymentMode,
    Status,
    Value_Date: valueDate,
    VocharDate: currentUploadDate,
    caseNo
  };

  const createdTxn = await Transaction.create(transaction);
  const loan = await Loan.findOne({ caseNo });

  if (loan) {
    loan.transactions = loan.transactions || [];
    loan.transactions.push(createdTxn._id as mongoose.Types.ObjectId);

    if (Status === "Completed") {
      loan.ledgerBalance = (loan.ledgerBalance || 0) + amount;
    }

    await loan.save();

    if (Status === "Completed") {
      await logCaseActivity(caseNo, "nach_payment", `NACH payment of ₹${amount} received (value date ${valueDate || "—"})`);
      await applyLedgerToSchedules(caseNo, "NACH payment");
    } else {
      await logCaseActivity(caseNo, "nach_failed", `NACH debit of ₹${amount} not completed — status "${Status ?? "unknown"}" (value date ${valueDate || "—"})`);
    }
  }
};


// The daily job can be started by the boot run, the midnight node-cron and
// /api/run-cron. Concurrent callers in this process share the run already in
// flight; across processes a lease in the JobLock collection keeps it to one.
type DueInstallmentsResult = { processed: number; skipped: number; alreadyRunning?: boolean };
const DUE_INSTALLMENTS_JOB = "due-installments";
let dueInstallmentsRun: Promise<DueInstallmentsResult> | null = null;

export const processDueInstallments = (): Promise<DueInstallmentsResult> => {
  if (!dueInstallmentsRun) {
    dueInstallmentsRun = (async () => {
      const owner = await acquireJobLock(DUE_INSTALLMENTS_JOB, 30 * 60 * 1000);
      if (!owner) return { processed: 0, skipped: 0, alreadyRunning: true };
      try {
        const result = await runDueInstallments();
        // Installments fall due by date, so every loan's stats can move daily.
        await refreshLoanStats();
        return result;
      } finally {
        await releaseJobLock(DUE_INSTALLMENTS_JOB, owner);
      }
    })().finally(() => {
      dueInstallmentsRun = null;
    });
  }
  return dueInstallmentsRun;
};

const runDueInstallments = async (): Promise<DueInstallmentsResult> => {
  const today = endOfToday();

  // Promote Pending -> Due for every installment whose date has arrived.
  await LoanSchedule.updateMany(
    { status: "Pending", voucherDate: { $lte: today } },
    { $set: { status: "Due" } }
  );

  // Cheap pre-filter: only cases whose ledger balance could cover at least
  // their smallest Due EMI need a settlement transaction at all.
  const dueByCase = await LoanSchedule.aggregate<{ _id: string; dueCount: number; minEmi: number }>([
    { $match: { status: "Due", voucherDate: { $lte: today } } },
    { $group: { _id: "$caseNo", dueCount: { $sum: 1 }, minEmi: { $min: "$emi" } } },
  ]);
  const totalDue = dueByCase.reduce((sum, c) => sum + c.dueCount, 0);
  if (totalDue === 0) return { processed: 0, skipped: 0 };

  const minEmiByCase = new Map(dueByCase.map((c) => [c._id, c.minEmi ?? 0]));
  const balances = await Loan.find(
    { caseNo: { $in: [...minEmiByCase.keys()] } },
    { caseNo: 1, ledgerBalance: 1 }
  ).lean();
  const candidates = balances.filter(
    (l) => (l.ledgerBalance ?? 0) >= (minEmiByCase.get(l.caseNo) ?? Infinity)
  );

  // One short transaction per case: the loan is re-read inside it, so a
  // payment posted while the job runs is never overwritten.
  let processed = 0;
  for (const { caseNo } of candidates) {
    try {
      processed += await runInTransaction(async () => {
        const loan = await Loan.findOne({ caseNo });
        return loan ? sweepLedger(loan, "daily auto-settlement") : 0;
      });
    } catch (err) {
      logger.error({ err, caseNo }, "Daily settlement failed");
    }
  }

  return { processed, skipped: totalDue - processed };
};

const addAmountToLedgerImpl = async (
  caseNo: string,
  amount: number,
  otherCharges: number = 0,
  paymentMode: string,
  remarks?: string,
  date?: Date
): Promise<{ success: boolean; ledgerBalance?: number; message?: string }> => {

  const loan = await Loan.findOne({ caseNo });

  if (!loan) {
    return { success: false, message: "Loan not found for provided caseNo." };
  }

  loan.ledgerBalance = (loan.ledgerBalance || 0) + amount;
  await loan.save();

  const transaction = await Transaction.create({
    caseNo,
    amount,
    otherCharges,
    paymentMode,
    remarks,
    ...(date && { date }),
  });
  loan.transactions = loan.transactions || [];
  loan.transactions.push(transaction._id as mongoose.Types.ObjectId);
  await loan.save();

  // Log the payment before sweeping it into EMIs, so the timeline reads
  // "payment added" followed by the EMIs it settled.
  await logCaseActivity(caseNo, "payment_added", `Payment of ₹${amount} added via ${paymentMode}${remarks ? ` — ${remarks}` : ""}`);

  // Process due installments for this case immediately after payment
  await applyLedgerToSchedules(caseNo, `${paymentMode} payment`);
  const updatedLoan = await Loan.findOne({ caseNo });


  return { success: true, ledgerBalance: updatedLoan?.ledgerBalance ?? loan.ledgerBalance };
};

// Moves surplus ledgerBalance from one case straight into another case's
// ledger as a payment, instead of the money just sitting unused on a
// completed case. Logged as two linked Transaction rows (one "out" on the
// source, one "in" on the destination) so each case's own transaction
// history shows exactly where the money went/came from, and editing or
// deleting either row (see editTransaction/deleteTransaction) reverses both
// sides together instead of leaving one case's ledger out of sync.
const transferLedgerBalanceImpl = async (
  fromCaseNo: string,
  toCaseNo: string,
  amount: number,
  remarks?: string,
  date?: Date
): Promise<{
  success: boolean;
  message?: string;
  fromLedgerBalance?: number;
  toLedgerBalance?: number;
}> => {
  if (fromCaseNo === toCaseNo) {
    return { success: false, message: "Source and destination case cannot be the same." };
  }
  if (!amount || amount <= 0) {
    return { success: false, message: "Amount must be greater than zero." };
  }

  const [fromLoan, toLoan] = await Promise.all([
    Loan.findOne({ caseNo: fromCaseNo }),
    Loan.findOne({ caseNo: toCaseNo }),
  ]);
  if (!fromLoan) return { success: false, message: `Case ${fromCaseNo} not found.` };
  if (!toLoan) return { success: false, message: `Case ${toCaseNo} not found.` };
  if ((fromLoan.ledgerBalance ?? 0) < amount) {
    return { success: false, message: `Case ${fromCaseNo} has insufficient ledger balance to transfer.` };
  }

  fromLoan.ledgerBalance = (fromLoan.ledgerBalance ?? 0) - amount;
  const outTxn = await Transaction.create({
    caseNo: fromCaseNo,
    amount: -amount,
    paymentMode: "Transfer",
    transferType: "out",
    linkedCaseNo: toCaseNo,
    remarks: remarks || `Transferred to ${toCaseNo}`,
    ...(date && { date }),
  });
  fromLoan.transactions = fromLoan.transactions || [];
  fromLoan.transactions.push(outTxn._id as mongoose.Types.ObjectId);
  await fromLoan.save();

  toLoan.ledgerBalance = (toLoan.ledgerBalance ?? 0) + amount;
  const inTxn = await Transaction.create({
    caseNo: toCaseNo,
    amount,
    paymentMode: "Transfer",
    transferType: "in",
    linkedCaseNo: fromCaseNo,
    linkedTransactionId: outTxn._id as mongoose.Types.ObjectId,
    remarks: remarks || `Received from ${fromCaseNo}`,
    ...(date && { date }),
  });
  toLoan.transactions = toLoan.transactions || [];
  toLoan.transactions.push(inTxn._id as mongoose.Types.ObjectId);
  await toLoan.save();

  outTxn.linkedTransactionId = inTxn._id as mongoose.Types.ObjectId;
  await outTxn.save();

  await logCaseActivity(fromCaseNo, "ledger_transfer_out", `₹${amount} settled out to case ${toCaseNo}${remarks ? ` — ${remarks}` : ""}`);
  await logCaseActivity(toCaseNo, "ledger_transfer_in", `₹${amount} settled in from case ${fromCaseNo}${remarks ? ` — ${remarks}` : ""}`);

  await applyLedgerToSchedules(toCaseNo, `ledger transfer from ${fromCaseNo}`);

  const updatedFromLoan = await Loan.findOne({ caseNo: fromCaseNo });
  const updatedToLoan = await Loan.findOne({ caseNo: toCaseNo });

  return {
    success: true,
    fromLedgerBalance: updatedFromLoan?.ledgerBalance ?? fromLoan.ledgerBalance,
    toLedgerBalance: updatedToLoan?.ledgerBalance ?? toLoan.ledgerBalance,
  };
};

const deleteTransactionImpl = async (transactionId: string): Promise<{ success: boolean; message?: string }> => {
  const transaction = await Transaction.findById(transactionId);
  if (!transaction) {
    return { success: false, message: "Transaction not found." };
  }

  const loan = await Loan.findOne({ caseNo: transaction.caseNo });
  if (!loan) {
    return { success: false, message: "Loan not found." };
  }

  const deletedAmount = transaction.amount || 0;

  // Subtract amount from ledger
  loan.ledgerBalance = (loan.ledgerBalance || 0) - (transaction.amount || 0);

  // Remove transaction from loan
  loan.transactions = loan.transactions?.filter(id => !id.equals(transaction._id as mongoose.Types.ObjectId)) || [];

  // Rollback EMIs
  await rollbackEmis(loan, transaction.amount || 0);

  // This transaction may be one half of an inter-case ledger transfer —
  // reverse the linked case's loan too (same amount/sign logic, mirrored),
  // so deleting either side gives the money back to wherever it came from
  // instead of leaving the other case's ledger holding a now-orphaned entry.
  let linkedCaseNoToResweep: string | undefined;
  let linkedCaseNoLogged: string | undefined;
  if (transaction.linkedTransactionId) {
    const linkedTxn = await Transaction.findById(transaction.linkedTransactionId);
    if (linkedTxn) {
      const linkedLoan = await Loan.findOne({ caseNo: linkedTxn.caseNo });
      if (linkedLoan) {
        linkedLoan.ledgerBalance = (linkedLoan.ledgerBalance || 0) - (linkedTxn.amount || 0);
        linkedLoan.transactions = linkedLoan.transactions?.filter(
          (id) => !id.equals(linkedTxn._id as mongoose.Types.ObjectId)
        ) || [];
        await rollbackEmis(linkedLoan, linkedTxn.amount || 0);
        linkedCaseNoToResweep = linkedLoan.caseNo;
      }
      linkedCaseNoLogged = linkedTxn.caseNo;
      await Transaction.findByIdAndDelete(linkedTxn._id);
    }
  }

  // Delete transaction
  await Transaction.findByIdAndDelete(transactionId);

  if (linkedCaseNoToResweep) {
    await applyLedgerToSchedules(linkedCaseNoToResweep, "re-applied after transfer delete");
  }

  if (linkedCaseNoLogged) {
    await logCaseActivity(transaction.caseNo as string, "transfer_deleted", `Ledger transfer with case ${linkedCaseNoLogged} deleted (₹${Math.abs(deletedAmount)} reversed)`);
    await logCaseActivity(linkedCaseNoLogged, "transfer_deleted", `Ledger transfer with case ${transaction.caseNo} deleted (₹${Math.abs(deletedAmount)} reversed)`);
  } else {
    await logCaseActivity(transaction.caseNo as string, "transaction_deleted", `Transaction of ₹${deletedAmount} (${transaction.paymentMode}) deleted`);
  }

  // Re-process remaining Due installments with current ledger balance
  if (transaction.caseNo) {
    await applyLedgerToSchedules(transaction.caseNo, "re-applied after transaction delete");
  }

  return { success: true };
};

// A foreclosed case shows its schedule only up to the foreclosure date: later
// rows stay stored (so unforeclose can restore them) but are hidden from reads.
export const visibleSchedules = <T extends { status?: string | null; voucherDate?: Date | null }>(
  rows: T[],
  loan?: { status?: string | null; foreclosureDate?: Date | null } | null
): T[] => {
  if (!loan || loan.status !== "foreclosed" || !loan.foreclosureDate) return rows;
  const cutoff = istDayEnd(istYmd(new Date(loan.foreclosureDate)));
  return rows.filter((r) => !(r.status === "Foreclosed" && r.voucherDate && new Date(r.voucherDate) > cutoff));
};

// Closes a loan out mid-tenure: pays off the remaining principal in one
// shot instead of walking the schedule EMI-by-EMI like every other payment
// path does. Remaining Pending/Due rows are marked "Foreclosed" (not
// "Paid") so reports can tell a case that ran its full term apart from one
// that was paid off early.
const foreclosureLoanImpl = async (
  caseNo: string,
  charges: number = 0,
  paymentMode: string = "Cash",
  remarks?: string,
  foreclosureDate?: Date,
  receivedAmount?: number
): Promise<{ success: boolean; message?: string; payoffAmount?: number; loan?: ILoan }> => {
  const closeDate = foreclosureDate ?? new Date();
  const loan = await Loan.findOne({ caseNo });
  if (!loan) {
    return { success: false, message: "Loan not found for provided caseNo." };
  }
  if (loan.status === "foreclosed") {
    return { success: false, message: "Loan is already foreclosed." };
  }
  if (loan.startDate && istYmd(closeDate) < istYmd(new Date(loan.startDate))) {
    return {
      success: false,
      message: `Foreclosure date can't be before the loan start date (${istYmd(new Date(loan.startDate))}).`,
    };
  }

  const remainingSchedules = await LoanSchedule.find({
    caseNo,
    status: { $in: ["Pending", "Due"] },
  });
  if (remainingSchedules.length === 0) {
    return { success: false, message: "Loan has no remaining installments — it is already fully paid." };
  }

  // Amount actually received is optional; default to outstanding principal + charges.
  const payoffAmount =
    receivedAmount !== undefined ? receivedAmount : Math.round((loan.principalOutstands ?? 0) + charges);

  // Only flip status — principalDue/futureUnearnedInterestLoanSchedule stay
  // as the original amortization schedule computed them, so an unforeclose
  // can restore these rows exactly instead of having to re-derive numbers
  // that were destroyed here.
  await LoanSchedule.updateMany(
    { caseNo, status: { $in: ["Pending", "Due"] } },
    { $set: { status: "Foreclosed" } }
  );

  const transaction = await Transaction.create({
    caseNo,
    amount: payoffAmount,
    otherCharges: charges,
    paymentMode,
    remarks: remarks || "Loan foreclosure settlement",
    date: closeDate,
  });
  loan.transactions = loan.transactions || [];
  loan.transactions.push(transaction._id as mongoose.Types.ObjectId);
  loan.foreclosureTransactionId = transaction._id as mongoose.Types.ObjectId;

  // Snapshot so unforecloseLoan can put these back exactly as they were.
  loan.preForeclosurePrincipalOutstands = loan.principalOutstands ?? 0;
  loan.preForeclosureFutureUnearnedInterest = loan.futureUnearnedInterest ?? 0;

  loan.principalOutstands = 0;
  loan.futureUnearnedInterest = 0;
  loan.status = "foreclosed";
  loan.foreclosureDate = closeDate;
  loan.foreclosureAmount = payoffAmount;
  loan.foreclosureCharges = charges;
  await loan.save();

  await logCaseActivity(caseNo, "foreclosed", `Case foreclosed — payoff ₹${payoffAmount}${remarks ? ` — ${remarks}` : ""}`);

  await refreshLoanStats([caseNo]);
  return { success: true, payoffAmount, loan };
};

// Reverses foreclosureLoan: restores the closed-out schedule rows to
// Pending/Due (whichever their date implies today) and puts the
// pre-foreclosure principal/interest snapshot back, then deletes the
// foreclosure payoff transaction it logged.
const unforecloseLoanImpl = async (
  caseNo: string
): Promise<{ success: boolean; message?: string; loan?: ILoan }> => {
  const loan = await Loan.findOne({ caseNo });
  if (!loan) {
    return { success: false, message: "Loan not found for provided caseNo." };
  }
  if (loan.status !== "foreclosed") {
    return { success: false, message: "Loan is not foreclosed." };
  }

  const today = new Date();
  today.setHours(23, 59, 59, 999);

  const foreclosedSchedules = await LoanSchedule.find({ caseNo, status: "Foreclosed" });
  for (const schedule of foreclosedSchedules) {
    schedule.status = schedule.voucherDate && schedule.voucherDate <= today ? "Due" : "Pending";
    await schedule.save();
  }

  loan.principalOutstands = loan.preForeclosurePrincipalOutstands ?? loan.principalOutstands;
  loan.futureUnearnedInterest = loan.preForeclosureFutureUnearnedInterest ?? loan.futureUnearnedInterest;
  loan.status = "active";
  loan.foreclosureDate = undefined;
  loan.foreclosureAmount = undefined;
  loan.foreclosureCharges = undefined;
  loan.preForeclosurePrincipalOutstands = undefined;
  loan.preForeclosureFutureUnearnedInterest = undefined;

  if (loan.foreclosureTransactionId) {
    await Transaction.findByIdAndDelete(loan.foreclosureTransactionId);
    loan.transactions = (loan.transactions || []).filter(
      (id) => !id.equals(loan.foreclosureTransactionId as mongoose.Types.ObjectId)
    );
    loan.foreclosureTransactionId = undefined;
  }

  await loan.save();

  await logCaseActivity(caseNo, "unforeclosed", "Foreclosure reversed — case active again");

  await refreshLoanStats([caseNo]);
  return { success: true, loan };
};

export const foreclosureLoansBulk = async (
  caseNos: string[]
): Promise<{ successCaseNos: string[]; failed: { caseNo: string; message: string }[] }> => {
  const successCaseNos: string[] = [];
  const failed: { caseNo: string; message: string }[] = [];

  for (const caseNo of caseNos) {
    const result = await foreclosureLoan(caseNo);
    if (result.success) {
      successCaseNos.push(caseNo);
    } else {
      failed.push({ caseNo, message: result.message || "Failed to foreclose" });
    }
  }

  return { successCaseNos, failed };
};

const editTransactionImpl = async (
  transactionId: string,
  updates: { amount?: number; otherCharges?: number; paymentMode?: string; remarks?: string; date?: Date }
): Promise<{ success: boolean; ledgerBalance?: number; message?: string }> => {
  const transaction = await Transaction.findById(transactionId);
  if (!transaction) {
    return { success: false, message: "Transaction not found." };
  }

  const loan = await Loan.findOne({ caseNo: transaction.caseNo });
  if (!loan) {
    return { success: false, message: "Loan not found." };
  }

  const oldAmount = transaction.amount || 0;
  const isTransfer = !!transaction.linkedTransactionId;

  // This transaction may be one half of an inter-case ledger transfer — the
  // two legs must stay equal and opposite, so check the linked case can
  // actually afford the new amount before anything is changed on either side.
  let linkedTxn: any = null;
  let linkedLoan: any = null;
  if (transaction.linkedTransactionId && updates.amount !== undefined) {
    linkedTxn = await Transaction.findById(transaction.linkedTransactionId);
    if (linkedTxn) {
      linkedLoan = await Loan.findOne({ caseNo: linkedTxn.caseNo });
      if (linkedLoan) {
        const linkedLedgerAfterRollback = (linkedLoan.ledgerBalance || 0) - (linkedTxn.amount || 0);
        const newLinkedAmount = -updates.amount;
        if (linkedLedgerAfterRollback + newLinkedAmount < 0) {
          return { success: false, message: "Linked case does not have enough ledger balance for this amount." };
        }
      }
    }
  }

  // Full rollback of old transaction
  loan.ledgerBalance = (loan.ledgerBalance || 0) - (transaction.amount || 0);
  await rollbackEmis(loan, transaction.amount || 0);

  const before = {
    otherCharges: transaction.otherCharges ?? 0,
    paymentMode: transaction.paymentMode ?? "",
    remarks: transaction.remarks ?? "",
    date: transaction.date ? new Date(transaction.date).toISOString().slice(0, 10) : "",
  };

  // Update transaction
  if (updates.amount !== undefined) transaction.amount = updates.amount;
  if (updates.otherCharges !== undefined) transaction.otherCharges = updates.otherCharges;
  if (updates.paymentMode !== undefined) transaction.paymentMode = updates.paymentMode;
  if (updates.remarks !== undefined) transaction.remarks = updates.remarks;
  if (updates.date !== undefined) transaction.date = updates.date;
  await transaction.save();

  // Apply new amount
  loan.ledgerBalance = (loan.ledgerBalance || 0) + (transaction.amount || 0);
  await loan.save();

  // Run cron logic
  await sweepLedger(loan, "re-applied after transaction edit");

  // Mirror the edited amount (opposite sign) onto the linked case so the
  // transfer stays balanced — e.g. editing the "in" leg up by 500 pulls
  // another 500 out of the "out" leg's case.
  if (linkedTxn && linkedLoan) {
    linkedLoan.ledgerBalance = (linkedLoan.ledgerBalance || 0) - (linkedTxn.amount || 0);
    await rollbackEmis(linkedLoan, linkedTxn.amount || 0);

    linkedTxn.amount = -(transaction.amount || 0);
    await linkedTxn.save();

    linkedLoan.ledgerBalance = (linkedLoan.ledgerBalance || 0) + (linkedTxn.amount || 0);
    await linkedLoan.save();
    await sweepLedger(linkedLoan, "re-applied after transaction edit");
  }

  if (isTransfer && linkedTxn) {
    const newAmount = transaction.amount || 0;
    await logCaseActivity(transaction.caseNo as string, "transfer_edited", `Ledger transfer with case ${linkedTxn.caseNo} changed: ₹${Math.abs(oldAmount)} → ₹${Math.abs(newAmount)}`);
    await logCaseActivity(linkedTxn.caseNo as string, "transfer_edited", `Ledger transfer with case ${transaction.caseNo} changed: ₹${Math.abs(oldAmount)} → ₹${Math.abs(newAmount)}`);
  } else {
    const after = {
      otherCharges: transaction.otherCharges ?? 0,
      paymentMode: transaction.paymentMode ?? "",
      remarks: transaction.remarks ?? "",
      date: transaction.date ? new Date(transaction.date).toISOString().slice(0, 10) : "",
    };
    const changes: string[] = [];
    if (oldAmount !== (transaction.amount || 0)) changes.push(`amount ₹${oldAmount} → ₹${transaction.amount}`);
    if (before.otherCharges !== after.otherCharges) changes.push(`other charges ₹${before.otherCharges} → ₹${after.otherCharges}`);
    if (before.paymentMode !== after.paymentMode) changes.push(`mode ${before.paymentMode || "—"} → ${after.paymentMode || "—"}`);
    if (before.date !== after.date) changes.push(`date ${before.date || "—"} → ${after.date || "—"}`);
    if (before.remarks !== after.remarks) changes.push(`remarks "${before.remarks}" → "${after.remarks}"`);
    await logCaseActivity(
      transaction.caseNo as string,
      "transaction_edited",
      `Transaction edited: ${changes.length ? changes.join("; ") : "no field changed"}`
    );
  }

  return { success: true, ledgerBalance: loan.ledgerBalance };
};

// Fields a user may edit on an existing case. Start date, EMI start date and
// tenure, annual interest and loan amount are handled separately
// (planTermChange / rebuildSchedule) because they regenerate the EMI schedule.
const EDITABLE_FIELDS: { key: string; label: string; sensitive?: boolean }[] = [
  { key: "name", label: "Name" },
  { key: "fatherName", label: "Father/Husband Name" },
  { key: "address", label: "Address" },
  { key: "contactNo", label: "Contact No" },
  { key: "umrnNo", label: "UMRN" },
  { key: "CHASSISNO", label: "Chassis No" },
  { key: "ENGINENO", label: "Engine No" },
  { key: "bankName", label: "Bank Name" },
  { key: "bankaccountnumber", label: "Bank Account No", sensitive: true },
  { key: "ifcecode", label: "IFSC" },
  { key: "accountype", label: "Account Type" },
  { key: "bankbranch", label: "Bank Branch" },
  { key: "addharNo", label: "Aadhaar No", sensitive: true },
  { key: "panNo", label: "PAN No", sensitive: true },
  { key: "voterId", label: "Voter ID", sensitive: true },
  { key: "rationCardNo", label: "Ration Card No", sensitive: true },
  { key: "vehicleCategory", label: "Vehicle Category" },
  { key: "vehicleMake", label: "Make" },
  { key: "vehicleModel", label: "Model" },
  { key: "yearOfMake", label: "Year of Make" },
  { key: "billValue", label: "Bill Value" },
  { key: "purpose", label: "Purpose" },
  { key: "rcNo", label: "RC/Vehicle No" },
];

// Stored as numbers; everything else in EDITABLE_FIELDS is a string.
const NUMERIC_FIELDS = new Set(["yearOfMake", "billValue"]);

// ID formats checked when a value is changed by edit; same rules as the
// bulk loan import (ID_COLUMNS in loanController) and the frontend forms.
const EDIT_FORMATS: Record<string, { pattern: RegExp; rule: string; strip?: RegExp }> = {
  addharNo: { pattern: /^\d{12}$/, rule: "must be 12 digits", strip: /[\s.-]/g },
  panNo: { pattern: /^[A-Z]{5}[0-9]{4}[A-Z]$/, rule: "format must be ABCDE1234F" },
  voterId: { pattern: /^[A-Z0-9/]{6,20}$/, rule: "6-20 letters/digits" },
  rationCardNo: { pattern: /^[A-Z0-9/-]{4,20}$/, rule: "4-20 letters/digits" },
  ifcecode: { pattern: /^[A-Z]{4}0[A-Z0-9]{6}$/, rule: "format must be ABCD0123456" },
};

// Case numbers are "<letters/underscores><digits>" (MG0012, MC0190,
// MGreen0001, Chomu_Tranch_01).
const CASE_NO_PATTERN = /^[A-Za-z][A-Za-z_]*\d+$/;

// The timeline is visible to every user, so Aadhaar/PAN/account numbers only
// show their last 4 characters there.
const maskValue = (v: string) => (v.length <= 4 ? "****" : `****${v.slice(-4)}`);

const normalizeField = (key: string, value: any): any => {
  if (key === "contactNo") {
    const list = Array.isArray(value) ? value : String(value ?? "").split(/[,\s/]+/);
    return list
      .map((n: any) => String(n).replace(/[^0-9]/g, ""))
      .filter((n: string) => n.length > 0)
      .map(Number);
  }
  // "1,50,000" -> "150000", so it compares equal to the stored number.
  if (NUMERIC_FIELDS.has(key)) return String(value ?? "").replace(/[,\s]/g, "");
  if (key === "rcNo") return String(value ?? "").replace(/\s+/g, "").toUpperCase();
  return String(value ?? "").trim();
};

const displayField = (key: string, value: any, sensitive?: boolean): string => {
  if (key === "contactNo") return (value as number[]).length ? (value as number[]).join(", ") : "—";
  const s = String(value ?? "");
  if (!s) return "—";
  return sensitive ? maskValue(s) : s;
};

// ---- loan terms: dates, tenure, interest rate, loan amount ---------------
// The end date is not stored: it is the last EMI, EMI start + (tenure - 1)
// months, so the UI edits it through the tenure.

interface TermPlan {
  startYmd: string;
  emiYmd: string;
  tenure: number;
  annualInterest: number;
  loanAmount: number;
  rebuild: boolean; // EMI start, tenure or interest rate changed: the schedule is regenerated
  changes: string[];
}

const planTermChange = (loan: any, updates: Record<string, any>): { error?: string; plan?: TermPlan } => {
  const given = (k: string) => updates[k] !== undefined && updates[k] !== null && String(updates[k]).trim() !== "";
  if (!given("startDate") && !given("emiDate") && !given("tenure") && !given("annualInterest") && !given("loanAmount")) return {};

  const oldStart = loan.startDate ? istYmd(new Date(loan.startDate)) : "";
  const oldEmi = loan.emiDate ? istYmd(new Date(loan.emiDate)) : "";
  const startYmd = given("startDate") ? String(updates.startDate).trim() : oldStart;
  const emiYmd = given("emiDate") ? String(updates.emiDate).trim() : oldEmi;
  const tenure = given("tenure") ? Number(String(updates.tenure).trim()) : Number(loan.tenure);
  const oldRate = Number(loan.annualInterest);
  const oldAmount = Number(loan.loanAmount);
  const loanAmount = given("loanAmount") ? Number(String(updates.loanAmount).replace(/[,\s₹]/g, "")) : oldAmount;
  const annualInterest = given("annualInterest") ? Number(String(updates.annualInterest).trim()) : oldRate;

  if (!isYmd(startYmd)) return { error: "Start date must be a valid date." };
  if (!isYmd(emiYmd)) return { error: "EMI start date must be a valid date." };
  if (!Number.isInteger(tenure) || tenure < 1 || tenure > 360) {
    return { error: "Tenure must be a whole number of months from 1 to 360." };
  }
  if (!Number.isFinite(annualInterest) || annualInterest <= 0 || annualInterest > 100) {
    return { error: "Annual interest must be a number above 0 and up to 100." };
  }
  if (!Number.isInteger(loanAmount) || loanAmount < 1 || loanAmount > 100000000) {
    return { error: "Loan amount must be a whole number of rupees above 0." };
  }
  if (emiYmd < startYmd) return { error: "EMI start date can't be before the loan start date." };

  const changes: string[] = [];
  if (startYmd !== oldStart) changes.push(`Start date: ${oldStart || "—"} → ${startYmd}`);
  if (emiYmd !== oldEmi) changes.push(`EMI start date: ${oldEmi || "—"} → ${emiYmd}`);
  if (tenure !== Number(loan.tenure)) changes.push(`Tenure: ${loan.tenure} → ${tenure} months`);
  if (annualInterest !== oldRate) changes.push(`Annual interest: ${oldRate}% → ${annualInterest}%`);
  if (loanAmount !== oldAmount) changes.push(`Loan amount: ₹${oldAmount} → ₹${loanAmount}`);
  if (!changes.length) return {};

  const rebuild =
    emiYmd !== oldEmi || tenure !== Number(loan.tenure) || annualInterest !== oldRate || loanAmount !== oldAmount;
  if (rebuild && loan.status === "foreclosed") {
    return { error: "This case is foreclosed. Undo the foreclosure before changing its EMI dates, tenure, interest rate or loan amount." };
  }
  return { plan: { startYmd, emiYmd, tenure, annualInterest, loanAmount, rebuild, changes } };
};

/**
 * Regenerates the EMI schedule from the loan's current terms. Every EMI paid
 * so far goes back to the ledger, then the ledger pays the new schedule's
 * Due EMIs oldest first, exactly as a payment would. Money is never lost:
 * what the new schedule can't use stays in the ledger balance.
 * Returns a summary line for the timeline. Call inside runInTransaction.
 */
const rebuildSchedule = async (loan: any): Promise<string> => {
  const old = await LoanSchedule.find({ caseNo: loan.caseNo });
  const paidBefore = old.filter((s) => s.status === "Paid");
  const returned = paidBefore.reduce((sum, s) => sum + (s.paidAmount || s.emi || 0), 0);

  // generateLoanSchedule dates by the server's clock; date the rows by the
  // Indian calendar instead so the result doesn't depend on the server's TZ.
  const rows = generateLoanSchedule(loan);
  const todayEnd = istDayEnd(istYmd(new Date()));
  rows.forEach((row, i) => {
    row.voucherDate = addIstMonths(loan.emiDate, i);
    row.status = row.voucherDate <= todayEnd ? "Due" : "Pending";
  });

  await LoanSchedule.deleteMany({ caseNo: loan.caseNo });
  const inserted = await LoanSchedule.insertMany(rows);
  loan.loanScheduleIds = inserted.map((d) => d._id.toString());

  let balances = {
    ledgerBalance: (loan.ledgerBalance ?? 0) + returned,
    principalOutstands: Math.round(loan.loanAmount),
    futureUnearnedInterest: rows.reduce((sum, r) => sum + r.interestAmt, 0),
  };
  const due = inserted
    .filter((s) => s.status === "Due")
    .sort((a, b) => new Date(a.voucherDate as any).getTime() - new Date(b.voucherDate as any).getTime());
  const toSettle = due.slice(0, countSettleable(balances.ledgerBalance, due));
  for (const s of toSettle) {
    balances = applyEmi(balances, s);
    s.status = "Paid";
    s.paidAmount = s.emi ?? 0;
  }
  if (toSettle.length) await LoanSchedule.bulkSave(toSettle);
  loan.ledgerBalance = balances.ledgerBalance;
  loan.principalOutstands = balances.principalOutstands;
  loan.futureUnearnedInterest = balances.futureUnearnedInterest;
  await loan.save();

  return (
    `EMI schedule rebuilt: ${rows.length} EMIs of ₹${rows[0]?.emi ?? 0}, ` +
    `last EMI ${rows.length ? istYmd(rows[rows.length - 1].voucherDate) : "—"}. ` +
    `${paidBefore.length} paid EMI(s) (₹${returned}) returned to the ledger, ` +
    `${toSettle.length} EMI(s) paid again from it; ledger balance now ₹${balances.ledgerBalance}`
  );
};

const updateLoanDetailsImpl = async (
  caseNo: string,
  updates: Record<string, any>,
  reason?: string
): Promise<{ success: boolean; message?: string; loan?: ILoan; caseNo?: string; changes?: string[] }> => {
  const loan: any = await Loan.findOne({ caseNo });
  if (!loan) return { success: false, message: `Case ${caseNo} not found.` };

  const changes: string[] = [];

  for (const field of EDITABLE_FIELDS) {
    if (!(field.key in updates)) continue;
    const next = normalizeField(field.key, updates[field.key]);
    const prev = normalizeField(field.key, loan[field.key]);
    if (JSON.stringify(prev) === JSON.stringify(next)) continue;
    if (field.key === "name" && !next) return { success: false, message: "Name cannot be empty." };
    if (field.key === "address" && !next) return { success: false, message: "Address cannot be empty." };
    if (field.key === "contactNo" && (next as number[]).length === 0) {
      return { success: false, message: "At least one contact number is required." };
    }
    if (NUMERIC_FIELDS.has(field.key) && next && !/^\d+(\.\d+)?$/.test(next as string)) {
      return { success: false, message: `${field.label} must be a number.` };
    }
    const fmt = EDIT_FORMATS[field.key];
    if (fmt && next) {
      const value = fmt.strip ? String(next).replace(fmt.strip, "") : String(next);
      if (!fmt.pattern.test(value)) return { success: false, message: `${field.label} ${fmt.rule}.` };
    }
    changes.push(
      `${field.label}: ${displayField(field.key, prev, field.sensitive)} → ${displayField(field.key, next, field.sensitive)}`
    );
    loan[field.key] = NUMERIC_FIELDS.has(field.key) ? (next ? Number(next) : undefined) : next;
  }

  // Case number rename: it is the key every other collection joins on, so it
  // has to be rewritten on the schedule, transactions, remarks and timeline too.
  const oldCaseNo: string = loan.caseNo;
  let newCaseNo = oldCaseNo;
  if (updates.caseNo !== undefined) {
    const requested = String(updates.caseNo).trim();
    if (requested !== oldCaseNo) {
      if (!CASE_NO_PATTERN.test(requested)) {
        return { success: false, message: "Case No must be letters followed by digits, e.g. MG00517 or Chomu_Tranch_01." };
      }
      if (await Loan.exists({ caseNo: requested })) {
        return { success: false, message: `Case No ${requested} already exists.` };
      }
      newCaseNo = requested;
    }
  }

  const terms = planTermChange(loan, updates);
  if (terms.error) return { success: false, message: terms.error };
  const termPlan = terms.plan;

  if (changes.length === 0 && newCaseNo === oldCaseNo && !termPlan) {
    return { success: false, message: "Nothing changed." };
  }

  loan.caseNo = newCaseNo;
  await loan.save();

  if (newCaseNo !== oldCaseNo) {
    // voucherIds are "<caseNo>/<emiNo>"; keep the EMI number, swap the case part.
    const schedules = await LoanSchedule.find({ caseNo: oldCaseNo });
    for (const s of schedules) {
      const emiNo = String(s.voucherId ?? "").split("/")[1];
      s.caseNo = newCaseNo;
      if (emiNo) s.voucherId = `${newCaseNo}/${emiNo}`;
      await s.save();
    }
    // Transaction_Reference is left as-is: it is the reference the bank sent
    // in the NACH file, kept as the original record of that payment.
    await Transaction.updateMany({ caseNo: oldCaseNo }, { $set: { caseNo: newCaseNo } });
    await Transaction.updateMany({ linkedCaseNo: oldCaseNo }, { $set: { linkedCaseNo: newCaseNo } });
    await CaseRemark.updateMany({ caseNo: oldCaseNo }, { $set: { caseNo: newCaseNo } });
    await CaseActivity.updateMany({ caseNo: oldCaseNo }, { $set: { caseNo: newCaseNo } });
    await logCaseActivity(
      newCaseNo,
      "case_no_changed",
      `Case No changed from ${oldCaseNo} to ${newCaseNo}${reason ? ` — ${reason}` : ""}`
    );
  }

  if (changes.length) {
    await logCaseActivity(
      newCaseNo,
      "case_edited",
      `Case details edited — ${changes.join("; ")}${reason ? ` — Reason: ${reason}` : ""}`
    );
  }

  if (termPlan) {
    loan.startDate = istDayStart(termPlan.startYmd);
    loan.emiDate = istDayStart(termPlan.emiYmd);
    loan.tenure = termPlan.tenure;
    loan.annualInterest = termPlan.annualInterest;
    loan.loanAmount = termPlan.loanAmount;
    await loan.save();
    const summary = termPlan.rebuild ? await rebuildSchedule(loan) : "";
    await logCaseActivity(
      newCaseNo,
      "loan_terms_changed",
      `Loan terms changed — ${termPlan.changes.join("; ")}${summary ? `. ${summary}` : ""}${reason ? ` — Reason: ${reason}` : ""}`
    );
    changes.push(...termPlan.changes);
  }

  if (newCaseNo !== oldCaseNo) {
    changes.unshift(`Case No: ${oldCaseNo} → ${newCaseNo}`);
  }

  await refreshLoanStats([newCaseNo]);
  return { success: true, loan, caseNo: newCaseNo, changes };
};

// Every operation that moves money or rewrites a case runs as one
// all-or-nothing MongoDB transaction (see config/transaction.ts).
export const createLoan = (...args: Parameters<typeof createLoanImpl>) =>
  runInTransaction(() => createLoanImpl(...args));
export const addAmountToLedger = (...args: Parameters<typeof addAmountToLedgerImpl>) =>
  runInTransaction(() => addAmountToLedgerImpl(...args));
export const transferLedgerBalance = (...args: Parameters<typeof transferLedgerBalanceImpl>) =>
  runInTransaction(() => transferLedgerBalanceImpl(...args));
export const deleteTransaction = (...args: Parameters<typeof deleteTransactionImpl>) =>
  runInTransaction(() => deleteTransactionImpl(...args));
export const foreclosureLoan = (...args: Parameters<typeof foreclosureLoanImpl>) =>
  runInTransaction(() => foreclosureLoanImpl(...args));
export const unforecloseLoan = (...args: Parameters<typeof unforecloseLoanImpl>) =>
  runInTransaction(() => unforecloseLoanImpl(...args));
export const editTransaction = (...args: Parameters<typeof editTransactionImpl>) =>
  runInTransaction(() => editTransactionImpl(...args));
export const updateLoanDetails = (...args: Parameters<typeof updateLoanDetailsImpl>) =>
  runInTransaction(() => updateLoanDetailsImpl(...args));
