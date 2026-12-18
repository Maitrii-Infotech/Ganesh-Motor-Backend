import { logger } from "../lib/logger";
import { Request, Response } from "express";
import { User } from "../models/userModel";
import CaseActivity from "../models/CaseActivity";
import { sendErrorResponse, sendSuccessResponse, STATUS_CODES } from "../helper";
import { escapeRegex } from "../services/loanService";
import { CaseDeleteError, deleteCase, listDeletedCases, restoreCase } from "../services/caseDeletion";
import { istDayEnd, istDayStart, isYmd } from "../lib/dates";

const one = (v: unknown) => (typeof v === "string" ? v.trim() : "");

// GET /api/activity?page=&limit=&caseNo=&type=a,b&actor=&from=YYYY-MM-DD&to=YYYY-MM-DD&q=
// Every timeline entry in the system, newest first: the single place to see
// who created, changed or deleted what. Entries of deleted cases stay here.
export const listActivity = async (req: Request, res: Response) => {
  try {
    const q = req.query;
    const page = Math.max(1, Math.floor(Number(q.page) || 1));
    const limit = Math.min(200, Math.max(1, Math.floor(Number(q.limit) || 50)));

    const filter: Record<string, any> = {};
    const caseNo = one(q.caseNo);
    if (caseNo) filter.caseNo = { $regex: `^${escapeRegex(caseNo)}`, $options: "i" };

    const types = one(q.type).split(",").map((t) => t.trim()).filter(Boolean);
    if (types.length) filter.type = { $in: types };

    const actor = one(q.actor);
    if (actor === "system") filter.source = "system";
    else if (actor) filter.actorEmail = actor;

    const from = one(q.from);
    const to = one(q.to);
    if ((from && !isYmd(from)) || (to && !isYmd(to))) {
      return sendErrorResponse(res, { message: "from and to must be YYYY-MM-DD" }, STATUS_CODES.BAD_REQUEST);
    }
    if (from || to) {
      filter.createdAt = {};
      if (from) filter.createdAt.$gte = istDayStart(from);
      if (to) filter.createdAt.$lte = istDayEnd(to);
    }

    const text = one(q.q);
    if (text) filter.message = { $regex: escapeRegex(text), $options: "i" };

    const [rows, total] = await Promise.all([
      CaseActivity.find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      CaseActivity.countDocuments(filter),
    ]);

    res.json({ success: true, data: rows, meta: { page, limit, total } });
  } catch (error: any) {
    logger.error({ err: error }, "Activity log fetch error");
    sendErrorResponse(res, { message: "Internal Server Error" }, STATUS_CODES.INTERNAL_SERVER_ERROR);
  }
};

// GET /api/activity/filters: the event types and users present, for the
// filter dropdowns on the activity log page.
export const activityFilters = async (_req: Request, res: Response) => {
  try {
    const [types, actors] = await Promise.all([
      CaseActivity.distinct("type"),
      CaseActivity.distinct("actorEmail", { actorEmail: { $nin: [null, ""] } }),
    ]);
    sendSuccessResponse(res, { types: types.sort(), actors: actors.sort() }, "Activity filters");
  } catch (error: any) {
    logger.error({ err: error }, "Activity filters fetch error");
    sendErrorResponse(res, { message: "Internal Server Error" }, STATUS_CODES.INTERNAL_SERVER_ERROR);
  }
};

const MIN_REASON_LENGTH = 5;

// Re-checks the logged-in user's own password before a destructive action.
// Answers the request itself and returns null when the check fails.
const checkPassword = async (req: Request, res: Response, password: string, notDone: string) => {
  const userId = (req as any).user?.userId;
  const user = userId ? await User.findById(userId) : null;
  if (!user) {
    sendErrorResponse(res, { message: "Please log in again." }, STATUS_CODES.UNAUTHORIZED);
    return null;
  }
  if (!(await user.comparePassword(password))) {
    // 403, not 401: the session is fine, and a 401 would log the user out.
    sendErrorResponse(res, { message: `Incorrect password. ${notDone}` }, STATUS_CODES.FORBIDDEN);
    return null;
  }
  return user;
};

// DELETE /api/loans/:caseNo  body { password, reason }
// Deletes the whole case (loan, EMI schedule, payments, remarks) after the
// logged-in user re-enters their own password. See services/caseDeletion.ts.
export const deleteLoanCase = async (req: Request, res: Response) => {
  try {
    const caseNo = String(req.params.caseNo ?? "").trim();
    const { password, reason } = req.body ?? {};
    if (typeof password !== "string" || !password) {
      return sendErrorResponse(res, { message: "Enter your password to delete this case." }, STATUS_CODES.BAD_REQUEST);
    }
    const why = typeof reason === "string" ? reason.trim() : "";
    if (why.length < MIN_REASON_LENGTH) {
      return sendErrorResponse(
        res,
        { message: `Give a reason for deleting this case (at least ${MIN_REASON_LENGTH} characters).` },
        STATUS_CODES.BAD_REQUEST
      );
    }

    const user = await checkPassword(req, res, password, "The case was not deleted.");
    if (!user) return;

    const result = await deleteCase(caseNo, why);
    logger.info({ caseNo, archiveId: result.archiveId, by: user.email }, "Case deleted");
    return sendSuccessResponse(res, result, `Case ${caseNo} deleted.`);
  } catch (error: any) {
    if (error instanceof CaseDeleteError) {
      return sendErrorResponse(res, { message: error.message }, error.status);
    }
    logger.error({ err: error }, "Case delete error");
    return sendErrorResponse(res, { message: error.message || "Internal Server Error" }, STATUS_CODES.INTERNAL_SERVER_ERROR);
  }
};

// GET /api/deleted-cases?page=&limit=
export const getDeletedCases = async (req: Request, res: Response) => {
  try {
    const page = Math.max(1, Math.floor(Number(req.query.page) || 1));
    const limit = Math.min(200, Math.max(1, Math.floor(Number(req.query.limit) || 50)));
    const { rows, total } = await listDeletedCases(page, limit);
    res.json({ success: true, data: rows, meta: { page, limit, total } });
  } catch (error: any) {
    logger.error({ err: error }, "Deleted cases fetch error");
    sendErrorResponse(res, { message: "Internal Server Error" }, STATUS_CODES.INTERNAL_SERVER_ERROR);
  }
};

// POST /api/deleted-cases/:id/restore  body { password }
export const restoreDeletedCase = async (req: Request, res: Response) => {
  try {
    const { password } = req.body ?? {};
    if (typeof password !== "string" || !password) {
      return sendErrorResponse(res, { message: "Enter your password to restore this case." }, STATUS_CODES.BAD_REQUEST);
    }
    const user = await checkPassword(req, res, password, "The case was not restored.");
    if (!user) return;

    const result = await restoreCase(String(req.params.id));
    logger.info({ caseNo: result.caseNo, archiveId: req.params.id, by: user.email }, "Case restored");
    return sendSuccessResponse(res, result, `Case ${result.caseNo} restored.`);
  } catch (error: any) {
    if (error instanceof CaseDeleteError) {
      return sendErrorResponse(res, { message: error.message }, error.status);
    }
    if (error?.code === 11000) {
      return sendErrorResponse(
        res,
        { message: "Some of this case's records exist again in the system, so it can't be restored as it was." },
        STATUS_CODES.CONFLICT
      );
    }
    logger.error({ err: error }, "Case restore error");
    return sendErrorResponse(res, { message: error.message || "Internal Server Error" }, STATUS_CODES.INTERNAL_SERVER_ERROR);
  }
};
