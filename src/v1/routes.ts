import { Router, Request, Response } from "express";
import { Loan } from "../models/loanModel";
import { LoanSchedule } from "../models/LoanSchedule";
import Transaction from "../models/Transaction";
import { ensureLoanStats } from "../services/loanStats";
import { casePrefixQuery, escapeRegex } from "../services/loanService";
import { resolveCasePrefix } from "../services/masterExportService";
import { toInstallmentDto, toLoanDetailDto, toLoanSummaryDto, toTransactionDto } from "./dto";

// Paginated, renamed read API. Mounted at /api/v1 behind requireAuth.
// Every list answers { success, data, meta: { page, limit, total } }.

const router = Router();

const LIFECYCLE: Record<string, string> = {
  pending: "ACTIVE",
  expired: "MATURED_OVERDUE",
  paid: "CLOSED",
  foreclosed: "FORECLOSED",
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
    console.error("v1 error:", err);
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
      and.push({ lifecycleStatus: LIFECYCLE[status] });
    }

    if (one(q.dealer)) {
      const prefix = resolveCasePrefix(q.dealer);
      if (!prefix) throw new BadRequest("dealer must be MG, MC or MGreen");
      and.push({ caseNo: casePrefixQuery(prefix) });
    }

    const term = one(q.q).slice(0, 100);
    if (term) {
      const rx = escapeRegex(term);
      and.push({
        $or: [
          { caseNo: { $regex: `^${rx}`, $options: "i" } },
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
        .skip(skip)
        .limit(limit)
        .lean(),
      Loan.countDocuments(filter),
    ]);
    return { success: true, data: rows.map(toLoanSummaryDto), meta: { page, limit, total } };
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
    const rows = await LoanSchedule.find({ caseNo: req.params.caseNo }).sort({ voucherDate: 1 }).lean();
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

export default router;
