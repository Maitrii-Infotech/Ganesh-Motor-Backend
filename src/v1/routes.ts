import { logger } from "../lib/logger";
import { Router, Request, Response } from "express";
import { Loan } from "../models/loanModel";
import { LoanSchedule } from "../models/LoanSchedule";
import Transaction from "../models/Transaction";
import { ensureLoanStats } from "../services/loanStats";
import { visibleSchedules, CASE_NO_COLLATION, caseNoSearchRegex, casePrefixQuery, escapeRegex } from "../services/loanService";
import { resolveCasePrefix } from "../services/masterExportService";
import { toInstallmentDto, toLoanDetailDto, toLoanSummaryDto, toTransactionDto } from "./dto";

// Paginated, renamed read API. Mounted at /api/v1 behind requireAuth.
// Every list answers { success, data, meta: { page, limit, total } }.

const router = Router();

// "paid" is the Closed tab: fully paid cases and foreclosed cases together.
const LIFECYCLE: Record<string, string[]> = {
  pending: ["ACTIVE"],
  expired: ["MATURED_OVERDUE"],
  paid: ["CLOSED", "FORECLOSED"],
  foreclosed: ["FORECLOSED"],
};

// API sort key -> stored field.
const LOAN_SORT: Record<string, string> = {
  caseNo: "caseNo",
  name: "name",
  loanAmount: "loanAmount",
  startDate: "startDate",
  principalOutstanding: "principalOutstands",
  ledgerBalance: "ledgerBalance",
  dueCount: "dueCount",
  dueAmount: "dueAmount",
  nextDueDate: "nextDueDate",
};

const LIST_PROJECTION = { loanScheduleIds: 0, transactions: 0 } as const;

class BadRequest extends Error {}

const paging = (q: Request["query"], maxLimit = 200) => {
  const page = Math.max(1, Math.floor(Number(q.page) || 1));
  const limit = Math.min(maxLimit, Math.max(1, Math.floor(Number(q.limit) || 50)));
  return { page, limit, skip: (page - 1) * limit };
};

const one = (v: unknown) => (typeof v === "string" ? v.trim() : "");

const send = async (res: Response, fn: () => Promise<unknown>): Promise<void> => {
  try {
    res.json(await fn());
  } catch (err) {
    if (err instanceof BadRequest) {
      res.status(400).json({ success: false, message: err.message });
      return;
    }
    logger.error({ err: err }, "v1 error");
    res.status(500).json({ success: false, message: "Internal server error" });
  }
};

// GET /loans?status=pending|expired|paid|foreclosed|all&dealer=MG|MC|MGreen
//            &q=&umrn=yes|no&page=&limit=&sort=-dueAmount
router.get("/loans", (req, res) =>
  send(res, async () => {
    const q = req.query;
    const and: Record<string, unknown>[] = [];

    const status = one(q.status) || "pending";
    if (status !== "all") {
      if (!LIFECYCLE[status]) throw new BadRequest(`status must be one of ${Object.keys(LIFECYCLE).join(", ")}, all`);
      and.push({ lifecycleStatus: { $in: LIFECYCLE[status] } });
    }

    if (one(q.dealer)) {
      const prefix = resolveCasePrefix(q.dealer);
      if (!prefix) throw new BadRequest("dealer must be MG, MC, MGreen or Chomu_Tranch_");
      and.push({ caseNo: casePrefixQuery(prefix) });
    }

    const term = one(q.q).slice(0, 100);
    if (term) {
      const rx = escapeRegex(term);
      and.push({
        $or: [
          { caseNo: { $regex: caseNoSearchRegex(term), $options: "i" } },
          { name: { $regex: rx, $options: "i" } },
        ],
      });
    }

    const umrn = one(q.umrn);
    if (umrn === "yes") and.push({ umrnNo: { $nin: [null, ""] } });
    else if (umrn === "no") and.push({ umrnNo: { $in: [null, ""] } });
    else if (umrn) throw new BadRequest("umrn must be yes or no");

    const sortRaw = one(q.sort) || "caseNo";
    const desc = sortRaw.startsWith("-");
    const sortField = LOAN_SORT[desc ? sortRaw.slice(1) : sortRaw];
    if (!sortField) throw new BadRequest(`sort must be one of ${Object.keys(LOAN_SORT).join(", ")} (prefix - for descending)`);

    await ensureLoanStats();
    const filter = and.length ? { $and: and } : {};
    const { page, limit, skip } = paging(q);
    const [rows, total] = await Promise.all([
      Loan.find(filter, LIST_PROJECTION)
        .sort({ [sortField]: desc ? -1 : 1, _id: 1 })
        .collation(CASE_NO_COLLATION)
        .skip(skip)
        .limit(limit)
        .lean(),
      Loan.countDocuments(filter),
    ]);
    return { success: true, data: rows.map(toLoanSummaryDto), meta: { page, limit, total } };
  })
);

// Every case number (a few KB), for "does this case exist?" checks in
// forms and import previews. Declared before /loans/:caseNo.
router.get("/loans/case-numbers", (_req, res) =>
  send(res, async () => {
    const rows = await Loan.find({}, { caseNo: 1, _id: 0 }).sort({ caseNo: 1 }).lean();
    return { success: true, data: rows.map((r) => r.caseNo) };
  })
);

router.get("/loans/:caseNo", (req, res) =>
  send(res, async () => {
    await ensureLoanStats();
    const loan = await Loan.findOne({ caseNo: req.params.caseNo }, LIST_PROJECTION).lean();
    if (!loan) {
      res.status(404);
      return { success: false, message: "Loan not found" };
    }
    return { success: true, data: toLoanDetailDto(loan) };
  })
);

// Full schedule (at most a few hundred rows per case), oldest first.
router.get("/loans/:caseNo/installments", (req, res) =>
  send(res, async () => {
    const [allRows, loan] = await Promise.all([
      LoanSchedule.find({ caseNo: req.params.caseNo }).sort({ voucherDate: 1 }).lean(),
      Loan.findOne({ caseNo: req.params.caseNo }, { status: 1, foreclosureDate: 1 }).lean(),
    ]);
    const rows = visibleSchedules(allRows, loan);
    return { success: true, data: rows.map(toInstallmentDto), meta: { total: rows.length } };
  })
);

// GET /transactions?caseNo=&page=&limit= : newest first.
router.get("/transactions", (req, res) =>
  send(res, async () => {
    const caseNo = one(req.query.caseNo);
    const filter = caseNo ? { caseNo } : {};
    const { page, limit, skip } = paging(req.query, 500);
    const [rows, total] = await Promise.all([
      Transaction.find(filter).sort({ date: -1, _id: -1 }).skip(skip).limit(limit).lean(),
      Transaction.countDocuments(filter),
    ]);
    return { success: true, data: rows.map(toTransactionDto), meta: { page, limit, total } };
  })
);

// GET /dashboard : portfolio KPIs, this month's demand vs collection,
// 12-month collections trend and a per-dealer split. Reads stored loan
// stats, so it stays a handful of index-backed aggregations.
const DEALER_EXPR = {
  $switch: {
    branches: [
      { case: { $regexMatch: { input: "$caseNo", regex: /^MGreen\d/i } }, then: "MGreen" },
      { case: { $regexMatch: { input: "$caseNo", regex: /^MG\d/i } }, then: "MG" },
      { case: { $regexMatch: { input: "$caseNo", regex: /^MC\d/i } }, then: "MC" },
      { case: { $regexMatch: { input: "$caseNo", regex: /^Chomu_Tranch_\d/i } }, then: "Chomu_Tranch_" },
    ],
    default: "Other",
  },
};
const OPEN = ["ACTIVE", "MATURED_OVERDUE"];

router.get("/dashboard", (_req, res) =>
  send(res, async () => {
    await ensureLoanStats();
    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const nextMonth = new Date(now.getFullYear(), now.getMonth() + 1, 1);
    const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const dayEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    const trendStart = new Date(now.getFullYear(), now.getMonth() - 11, 1);

    const [byStatus, byDealer, month, today, trend] = await Promise.all([
      Loan.aggregate([
        {
          $group: {
            _id: "$lifecycleStatus",
            count: { $sum: 1 },
            principalOutstanding: { $sum: { $ifNull: ["$principalOutstands", 0] } },
            dueAmount: { $sum: { $ifNull: ["$dueAmount", 0] } },
            loansWithDue: { $sum: { $cond: [{ $gt: ["$dueCount", 0] }, 1, 0] } },
            unapplied: {
              $sum: {
                $max: [0, { $subtract: [{ $ifNull: ["$ledgerBalance", 0] }, { $ifNull: ["$dueAmount", 0] }] }],
              },
            },
          },
        },
      ]),
      Loan.aggregate([
        { $match: { lifecycleStatus: { $in: OPEN } } },
        {
          $group: {
            _id: DEALER_EXPR,
            count: { $sum: 1 },
            principalOutstanding: { $sum: { $ifNull: ["$principalOutstands", 0] } },
            dueAmount: { $sum: { $ifNull: ["$dueAmount", 0] } },
          },
        },
        { $sort: { _id: 1 } },
      ]),
      LoanSchedule.aggregate([
        { $match: { voucherDate: { $gte: monthStart, $lt: nextMonth }, status: { $ne: "Foreclosed" } } },
        {
          $group: {
            _id: null,
            count: { $sum: 1 },
            demand: { $sum: { $ifNull: ["$emi", 0] } },
            collected: { $sum: { $cond: [{ $eq: ["$status", "Paid"] }, { $ifNull: ["$emi", 0] }, 0] } },
            paidCount: { $sum: { $cond: [{ $eq: ["$status", "Paid"] }, 1, 0] } },
          },
        },
      ]),
      LoanSchedule.aggregate([
        { $match: { voucherDate: { $gte: dayStart, $lt: dayEnd }, status: { $ne: "Foreclosed" } } },
        { $group: { _id: null, count: { $sum: 1 }, amount: { $sum: { $ifNull: ["$emi", 0] } } } },
      ]),
      Transaction.aggregate([
        { $match: { date: { $gte: trendStart }, transferType: { $exists: false } } },
        {
          $group: {
            _id: { y: { $year: { date: "$date", timezone: "+05:30" } }, m: { $month: { date: "$date", timezone: "+05:30" } } },
            amount: { $sum: { $ifNull: ["$amount", { $ifNull: ["$Amount", 0] }] } },
            count: { $sum: 1 },
          },
        },
        { $sort: { "_id.y": 1, "_id.m": 1 } },
      ]),
    ]);

    const s = (k: string) => byStatus.find((r) => r._id === k) ?? {};
    const open = byStatus.filter((r) => OPEN.includes(r._id));
    const sum = (rows: any[], f: string) => rows.reduce((t, r) => t + (r[f] ?? 0), 0);
    const m = month[0] ?? { count: 0, demand: 0, collected: 0, paidCount: 0 };

    // Fill empty months so the chart always has 12 points.
    const trendMap = new Map(trend.map((t) => [`${t._id.y}-${t._id.m}`, t]));
    const collections = Array.from({ length: 12 }, (_, i) => {
      const d = new Date(trendStart.getFullYear(), trendStart.getMonth() + i, 1);
      const t = trendMap.get(`${d.getFullYear()}-${d.getMonth() + 1}`);
      return { month: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`, amount: t?.amount ?? 0, count: t?.count ?? 0 };
    });

    return {
      success: true,
      data: {
        loans: {
          active: s("ACTIVE").count ?? 0,
          overdue: s("MATURED_OVERDUE").count ?? 0,
          closed: s("CLOSED").count ?? 0,
          foreclosed: s("FORECLOSED").count ?? 0,
          total: sum(byStatus, "count"),
        },
        principalOutstanding: sum(open, "principalOutstanding"),
        overdue: { loans: sum(open, "loansWithDue"), amount: sum(open, "dueAmount") },
        unappliedBalance: sum(open, "unapplied"),
        thisMonth: {
          installments: m.count,
          paidInstallments: m.paidCount,
          demand: m.demand,
          // EMIs are marked Paid only on their due date, so receipts this
          // month (not Paid status) measure collection against demand.
          settled: m.collected,
          received: collections[11].amount,
          efficiency: m.demand ? collections[11].amount / m.demand : null,
        },
        dueToday: { installments: today[0]?.count ?? 0, amount: today[0]?.amount ?? 0 },
        collections,
        dealers: byDealer.map((d) => ({ dealer: d._id, loans: d.count, principalOutstanding: d.principalOutstanding, dueAmount: d.dueAmount })),
      },
    };
  })
);

export default router;
