import { logger } from "../lib/logger";
import { Request, Response } from "express";
import * as loanService from "../services/loanService";
import { Loan } from "../models/loanModel";
import { LoanSchedule } from "../models/LoanSchedule";
import csv from "csv-parser";
import {
  sendErrorResponse,
  sendSuccessResponse,
  STATUS_CODES,
} from "../helper";
import {
  buildInstallmentLedger,
  generateMasterExport,
  generateCaseAmortExport,
  resolveCasePrefix,
} from "../services/masterExportService";
import XLSX from "xlsx";
import Transaction from "../models/Transaction";
import CaseRemark from "../models/CaseRemark";
import CaseActivity from "../models/CaseActivity";
import { Readable } from "stream";
import { isYmd, istDayStart, istYmd } from "../lib/dates";
import * as nocService from "../services/nocService";
import { logCaseActivity, logSystemActivity } from "../services/caseActivity";

function bufferToStream(buffer: Buffer): Readable {
  return Readable.from(buffer);
}

// The sheet's declared !ref range can go stale (e.g. rows appended after
// the file's last save by some tools) and sheet_to_json only scans within
// that range — silently truncating real rows with no error. Recompute the
// range from the actual cells present before parsing.
function expandSheetRange(sheet: XLSX.WorkSheet): void {
  let maxRow = -1;
  let maxCol = -1;
  for (const key in sheet) {
    if (key[0] === "!") continue;
    const cell = XLSX.utils.decode_cell(key);
    if (cell.r > maxRow) maxRow = cell.r;
    if (cell.c > maxCol) maxCol = cell.c;
  }
  if (maxRow < 0) return;
  const range = XLSX.utils.decode_range(sheet["!ref"] || "A1");
  range.e.r = Math.max(range.e.r, maxRow);
  range.e.c = Math.max(range.e.c, maxCol);
  sheet["!ref"] = XLSX.utils.encode_range(range);
}


// Bulk ledger text dates are US-style M/D/YYYY (e.g. "7/30/2026" = July 30) —
// unlike the NACH return files, which are DD/MM/YYYY. Reusing
// parseDDMMYYYY here silently swapped day/month (and could roll the date
// years into the future whenever the true day exceeded 12).
// YYYY-MM-DD is accepted too, since it can't be misread.
// Real Excel date cells don't come through here as text: see
// excelCellToLocalDay in bulkLedgerUpload.
const BULK_LEDGER_DATE_HINT = "use M/D/YYYY (e.g. 8/14/2025) or YYYY-MM-DD";
function parseMDYYYY(value: unknown): Date | undefined {
  if (value instanceof Date) {
    return isNaN(value.getTime()) ? undefined : value;
  }
  const str = String(value ?? "").trim();
  const iso = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (iso) {
    const [, y, m, d] = iso.map(Number);
    const date = new Date(y, m - 1, d);
    return date.getMonth() === m - 1 && date.getDate() === d ? date : undefined;
  }
  const match = str.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2}|\d{4})$/);
  if (!match) return undefined;
  const [, month, day, rawYear] = match;
  const year =
    rawYear.length === 2 ? 2000 + Number(rawYear) : Number(rawYear);
  const date = new Date(year, Number(month) - 1, Number(day));
  if (date.getMonth() !== Number(month) - 1) return undefined;
  return isNaN(date.getTime()) ? undefined : date;
}

// SheetJS (cellDates) can return an Excel date a few seconds off local
// midnight — in IST, 14 Aug comes back as 13 Aug 23:59:50. Round to the
// nearest local day so the payment doesn't land on the previous date.
function excelCellToLocalDay(cell: Date): Date {
  const roundUp = cell.getHours() >= 12;
  return new Date(cell.getFullYear(), cell.getMonth(), cell.getDate() + (roundUp ? 1 : 0));
}

export const createLoan = async (req: Request, res: Response) => {
  try {
    const loan = await loanService.createLoan(req.body);
    sendSuccessResponse(
      res,
      loan,
      "Loan created successfully",
      STATUS_CODES.CREATED
    );
  } catch (error: any) {
    logger.error({ err: error }, "Error creating loan");
    sendErrorResponse(res, error, STATUS_CODES.BAD_REQUEST);
  }
};

const parseContactNumbers = (raw: string): string[] => {
  const cleaned = (raw || "").replace(/[^0-9]/g, "");
  const numbers: string[] = [];
  for (let i = 0; i < cleaned.length; i += 10) {
    const chunk = cleaned.slice(i, i + 10);
    if (chunk.length >= 8 && chunk.length <= 10) {
      numbers.push(chunk);
    }
  }

  return numbers;
};

// Header lookup that ignores case, spaces and punctuation, so "Voter ID",
// "voterId" and "VOTER_ID" all match.
const normalizeHeader = (k: string) => k.toLowerCase().replace(/[^a-z0-9]/g, "");
const pickColumn = (row: any, aliases: readonly string[]): any => {
  if (!row) return undefined;
  for (const key of Object.keys(row)) {
    if (aliases.includes(normalizeHeader(key))) return row[key];
  }
  return undefined;
};

// Optional ID columns. Patterns are the same rules as the Register New Loan
// form. Sensitive values are not echoed back in the failed-rows list.
const ID_COLUMNS = [
  {
    field: "addharNo",
    label: "Aadhaar No",
    aliases: ["aadhaar", "aadhar", "addhar", "aadhaarno", "aadharno", "addharno", "aadhaarnumber",
      "aadharnumber", "aadhaarcard", "aadharcard", "aadhaarcardno", "aadharcardno", "uid", "uidno"],
    // People write it as "1234 5678 9012" or "1234-5678-9012".
    clean: (v: string) => v.replace(/[-.]/g, ""),
    pattern: /^\d{12}$/,
    rule: "must be 12 digits",
    sensitive: true,
  },
  {
    field: "panNo",
    label: "PAN No",
    aliases: ["pan", "panno", "pannumber", "pancard", "pancardno"],
    clean: (v: string) => v,
    pattern: /^[A-Z]{5}[0-9]{4}[A-Z]$/,
    rule: "format must be ABCDE1234F",
    sensitive: true,
  },
  {
    field: "voterId",
    label: "Voter ID",
    aliases: ["voterid", "voteridno", "voteridnumber", "epic", "epicno", "voterno"],
    clean: (v: string) => v,
    pattern: /^[A-Z0-9/]{6,20}$/,
    rule: "6-20 letters/digits",
    sensitive: false,
  },
  {
    field: "rationCardNo",
    label: "Ration Card No",
    aliases: ["rationcardno", "rationcard", "rationcardnumber", "rationno", "rationid"],
    clean: (v: string) => v,
    pattern: /^[A-Z0-9/-]{4,20}$/,
    rule: "4-20 letters/digits",
    sensitive: false,
  },
] as const;

// Excel shows a long all-digit ID (e.g. a 12-digit Aadhaar) in General
// format as "1.23457E+11", and that display text is what a raw:false read
// returns. Prefer the underlying numeric cell value when there is one.
const readIdColumn = (row: any, rawRow: any, aliases: readonly string[]): string => {
  const raw = pickColumn(rawRow, aliases);
  const value = typeof raw === "number" && Number.isInteger(raw) ? raw : pickColumn(row, aliases);
  return String(value ?? "").replace(/\s+/g, "").toUpperCase();
};

// Optional vehicle columns. Empty cells are skipped.
const VEHICLE_TEXT_COLUMNS = [
  { field: "vehicleCategory", aliases: ["vehiclecategory", "category", "vehicletype"] },
  { field: "vehicleMake", aliases: ["vehiclemake", "make"] },
  { field: "vehicleModel", aliases: ["vehiclemodel", "model"] },
  { field: "purpose", aliases: ["purpose", "loanpurpose"] },
  { field: "rcNo", aliases: ["rcno", "rcnumber", "rc", "vehicleno", "vehiclenumber", "rcvehicleno", "registrationno"] },
] as const;
const VEHICLE_NUMBER_COLUMNS = [
  { field: "yearOfMake", label: "Year of Make", aliases: ["yearofmake", "year", "makeyear", "yearofmanufacture", "mfgyear"] },
  { field: "billValue", label: "Bill Value", aliases: ["billvalue", "billvaluecost", "billvaluecostrs", "cost", "vehiclecost", "billamount"] },
] as const;

function parseRowToLoan(row: any, failed: any[], rawRow?: any) {
  const contactNos = parseContactNumbers(String(row["contactNo"] || ""));
  const rowCaseNo = () => String(row["caseNo"] || row["Case No"] || "").trim();

  const ids: Record<string, string> = {};
  for (const col of ID_COLUMNS) {
    const value = col.clean(readIdColumn(row, rawRow, col.aliases));
    if (!value) continue;
    if (!col.pattern.test(value)) {
      const shown = col.sensitive ? "" : ` "${value}"`;
      failed.push({ caseNo: rowCaseNo(), error: `Invalid ${col.label}${shown} (${col.rule})` });
      return null;
    }
    ids[col.field] = value;
  }

  const vehicle: Record<string, string | number> = {};
  for (const col of VEHICLE_TEXT_COLUMNS) {
    let value = String(pickColumn(row, col.aliases) ?? "").trim();
    if (col.field === "rcNo") value = value.replace(/\s+/g, "").toUpperCase();
    if (value) vehicle[col.field] = value;
  }
  for (const col of VEHICLE_NUMBER_COLUMNS) {
    const value = String(pickColumn(row, col.aliases) ?? "").replace(/[,\s₹]/g, "");
    if (!value) continue;
    if (!/^\d+(\.\d+)?$/.test(value)) {
      failed.push({ caseNo: rowCaseNo(), error: `Invalid ${col.label} "${value}" (must be a number)` });
      return null;
    }
    vehicle[col.field] = Number(value);
  }

  const parsedRow = {
    caseNo: String(row["caseNo"] || "").trim(),
    name: String(row["name"] || "").trim(),
    address: String(row["address"] || "").trim(),
    ENGINENO: String(row["ENGINENO"] || "").trim(),
    CHASSISNO: String(row["CHASSISNO"] || "").trim(),
    umrnNo: String(row["umrnNo"] || "").trim(),
    contactNo: contactNos,
    loanAmount: Number(String(row["loanAmount"] || "").replace(/,/g, "")),
    tenure: Number(String(row["tenure"] || "").replace(/[^0-9]/g, "")),
    annualInterest: Number(String(row["annualInterest"] || "").replace(/[^0-9.]/g, "")),
    startDate: new Date(row["startDate"]),
    emiDate: new Date(row["emiDate"]),
    ...ids,
    ...vehicle,
  };

  const invalid = [
    !parsedRow.caseNo,
    !parsedRow.name,
    !Array.isArray(parsedRow.contactNo) || parsedRow.contactNo.length === 0,
    isNaN(parsedRow.loanAmount),
    isNaN(parsedRow.tenure),
    isNaN(parsedRow.annualInterest),
    !(parsedRow.startDate instanceof Date && !isNaN(parsedRow.startDate.getTime())),
    !(parsedRow.emiDate instanceof Date && !isNaN(parsedRow.emiDate.getTime())),
  ].some(Boolean);

  if (invalid) {
    failed.push({ caseNo: parsedRow.caseNo || row["Case No"], error: "Invalid or missing fields" });
    return null;
  }
  return parsedRow;
}

export const uploadLoansCSV = async (req: Request, res: Response) => {
  try {
    if (!req.file) {
      return sendErrorResponse(res, { message: "File not uploaded" }, 400);
    }

    const ext = req.file.originalname.split(".").pop()?.toLowerCase();
    const loans: any[] = [];
    const failed: any[] = [];

    if (ext === "xlsx" || ext === "xls") {
      // Parse XLSX/XLS from buffer
      const workbook = XLSX.read(req.file.buffer, { type: "buffer", cellDates: true });
      const sheet = workbook.Sheets[workbook.SheetNames[0]];
      const rows: any[] = XLSX.utils.sheet_to_json(sheet, { raw: false });
      // Same rows with underlying cell values, for ID columns (see readIdColumn).
      const rawRows: any[] = XLSX.utils.sheet_to_json(sheet, { raw: true });
      rows.forEach((row, i) => {
        const parsed = parseRowToLoan(row, failed, rawRows[i]);
        if (parsed) loans.push(parsed);
      });
    } else {
      // Parse CSV from buffer
      await new Promise<void>((resolve, reject) => {
        bufferToStream(req.file!.buffer)
          .pipe(csv())
          .on("data", (row) => {
            const parsed = parseRowToLoan(row, failed);
            if (parsed) loans.push(parsed);
          })
          .on("end", resolve)
          .on("error", reject);
      });
    }

    // ?dryRun=1: run the same parsing and checks, plus "already exists" and
    // in-file duplicates, and report what an import would do. Writes nothing.
    if (req.query.dryRun === "1") {
      const existing = new Set(
        (await Loan.find({ caseNo: { $in: loans.map((l) => l.caseNo) } }, { caseNo: 1 }).lean()).map((l) => l.caseNo)
      );
      const seen = new Set<string>();
      const valid: any[] = [];
      for (const l of loans) {
        if (existing.has(l.caseNo)) failed.push({ caseNo: l.caseNo, error: "Case number already exists" });
        else if (seen.has(l.caseNo)) failed.push({ caseNo: l.caseNo, error: "Case number appears twice in this file" });
        else valid.push({ caseNo: l.caseNo, name: l.name, loanAmount: l.loanAmount, tenure: l.tenure, annualInterest: l.annualInterest });
        seen.add(l.caseNo);
      }
      return sendSuccessResponse(res, { dryRun: true, valid, failed }, "File checked", 200);
    }

    const inserted: any[] = [];
    for (const data of loans) {
      try {
        await loanService.createLoan(data);
        inserted.push({ caseNo: data.caseNo });
      } catch (err: any) {
        failed.push({ caseNo: data.caseNo, error: err?.message || "Unknown error" });
      }
    }

    await logSystemActivity(
      "loans_imported",
      `Loan file "${req.file.originalname}" imported — ${inserted.length} case(s) created, ${failed.length} row(s) failed`
    );
    sendSuccessResponse(res, { inserted, failed }, "File processed successfully", 200);
  } catch (error: any) {
    sendErrorResponse(res, error.message || "Internal Server Error", 500);
  }
};

export const uploadUmrnFile = async (req: Request, res: Response) => {
  try {
    if (!req.file) {
      return sendErrorResponse(res, { message: "No file uploaded" }, 400);
    }

    const ext = req.file.originalname.split(".").pop()?.toLowerCase();
    const results: { caseNo: string; umrnNo: string }[] = [];

    if (ext === "xlsx" || ext === "xls") {
      const workbook = XLSX.read(req.file.buffer, { type: "buffer" });
      const sheet = workbook.Sheets[workbook.SheetNames[0]];
      const rows: any[] = XLSX.utils.sheet_to_json(sheet, { raw: false });
      for (const data of rows) {
        results.push({
          caseNo: String(data.caseNo || data["Case No"] || "").trim(),
          umrnNo: String(data["UMRN No"] || data.umrnNo || "").trim(),
        });
      }
    } else {
      await new Promise<void>((resolve, reject) => {
        bufferToStream(req.file!.buffer)
          .pipe(csv())
          .on("data", (data) => {
            results.push({
              caseNo: String(data.caseNo || data["Case No"] || "").trim(),
              umrnNo: String(data["UMRN No"] || data.umrnNo || "").trim(),
            });
          })
          .on("end", resolve)
          .on("error", reject);
      });
    }

    if (req.query.dryRun === "1") {
      return sendSuccessResponse(res, await loanService.previewUmrnFile(results), "File checked", 200);
    }
    const summary = await loanService.processUmrnFile(results);
    await logSystemActivity("umrn_file_uploaded", `UMRN file "${req.file.originalname}" uploaded — ${results.length} row(s)`);
    sendSuccessResponse(res, summary, "File processed successfully", 200);
  } catch (error: any) {
    logger.error({ err: error }, "Upload file error");
    sendErrorResponse(res, error.message, 500);
  }
};

export const getLoanSchedule = async (req: Request, res: Response) => {
  try {
    const { caseNo } = req.params;

    const loan = await Loan.findOne({ caseNo });
    if (!loan) {
      return sendErrorResponse(
        res,
        { message: "Loan not found" },
        STATUS_CODES.NOT_FOUND
      );
    }

    // The amortization chart shows every row, including the ones a
    // foreclosure closed out (status "Foreclosed"): the UI greys them out as
    // inactive instead of hiding them.
    const schedule = await LoanSchedule.find({ caseNo }).sort({ voucherDate: 1 });
    return sendSuccessResponse(
      res,
      { loan, schedule },
      "Loan schedule fetched successfully"
    );
  } catch (error: any) {
    logger.error({ err: error }, "Error fetching loan schedule");
    return sendErrorResponse(res, error, STATUS_CODES.INTERNAL_SERVER_ERROR);
  }
};

export const filterLoans = async (req: Request, res: Response) => {
  try {
    const { caseNo, name, prefix } = req.query; // prefix => MG / MC / MGreen

    const loans = await loanService.filterLoans({
      caseNo: caseNo as string,
      name: name as string,
      prefix: prefix as string,
    });

    sendSuccessResponse(res, loans, "Loans filtered successfully");
  } catch (error: any) {
    logger.error({ err: error }, "Error filtering loans");
    sendErrorResponse(res, error, STATUS_CODES.INTERNAL_SERVER_ERROR);
  }
};

export const getAllLoans = async (_req: Request, res: Response) => {
  try {
    const loans = await loanService.getAllLoans();
    sendSuccessResponse(res, loans, "All loans fetched successfully");
  } catch (error: any) {
    logger.error({ err: error }, "Error fetching loans");
    sendErrorResponse(res, error, STATUS_CODES.INTERNAL_SERVER_ERROR);
  }
};

export const getPaidLoans = async (_req: Request, res: Response) => {
  try {
    const loans = await loanService.getPaidLoans();

    sendSuccessResponse(res, loans, "All loans fetched successfully");
  } catch (error: any) {
    logger.error({ err: error }, "Error fetching loans");
    sendErrorResponse(res, error, STATUS_CODES.INTERNAL_SERVER_ERROR);
  }
};

export const getForeclosedLoans = async (_req: Request, res: Response) => {
  try {
    const loans = await loanService.getForeclosedLoans();
    sendSuccessResponse(res, loans, "Foreclosed loans fetched successfully");
  } catch (error: any) {
    logger.error({ err: error }, "Error fetching foreclosed loans");
    sendErrorResponse(res, error, STATUS_CODES.INTERNAL_SERVER_ERROR);
  }
};

export const getExpiredLoans = async (_req: Request, res: Response) => {
  try {
    const loans = await loanService.getExpiredLoans();
    sendSuccessResponse(res, loans, "Expired loans fetched successfully");
  } catch (error: any) {
    logger.error({ err: error }, "Error fetching expired loans");
    sendErrorResponse(res, error, STATUS_CODES.INTERNAL_SERVER_ERROR);
  }
};

export const getLedgerLoans = async (req: Request, res: Response) => {
  try {
    const { status, caseNo, name, prefix } = req.query;

    const loans = await loanService.getLedgerLoans({
      status: status as "pending" | "paid" | "foreclosed" | "expired" | undefined,
      caseNo: caseNo as string,
      name: name as string,
      prefix: prefix as string,
    });

    sendSuccessResponse(res, loans, "Ledger loans fetched successfully");
  } catch (error: any) {
    logger.error({ err: error }, "Error fetching ledger loans");
    sendErrorResponse(res, error, STATUS_CODES.INTERNAL_SERVER_ERROR);
  }
};

export const downloadLedgerCSV = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const { status, caseNo, name, prefix } = req.query;

    const csvData = await loanService.generateLedgerCSV({
      status: status as "pending" | "paid" | "foreclosed" | "expired" | undefined,
      caseNo: caseNo as string,
      name: name as string,
      prefix: prefix as string,
    });

    res.header("Content-Type", "text/csv");
    res.attachment("ledger_export.csv");
    await logSystemActivity("export_downloaded", "Ledger CSV downloaded");
    res.send(csvData);
  } catch (error: any) {
    logger.error({ err: error }, "Ledger CSV Download Error");
    sendErrorResponse(res, error, STATUS_CODES.INTERNAL_SERVER_ERROR);
  }
};

export const getPrincipalDue = async (req: Request, res: Response) => {
  try {
    const { date } = req.query;
    if (!date) {
      return sendErrorResponse(
        res,
        { message: "Date query parameter is required" },
        STATUS_CODES.BAD_REQUEST
      );
    }
    const principalDue = await loanService.getPrincipalOutstandingForLast30Days(
      new Date(date as string)
    );
    sendSuccessResponse(
      res,
      { principalDue },
      "Principal due fetched successfully"
    );
  } catch (error: any) {
    logger.error({ err: error }, "Error fetching principal due");
    sendErrorResponse(
      res,
      error.message || "Internal Server Error",
      STATUS_CODES.INTERNAL_SERVER_ERROR
    );
  }
};

export const filterLoanSchedule = async (req: Request, res: Response) => {
  try {
    const { startDate, endDate, caseNo } = req.query;

    if (!startDate || !endDate) {
      return sendErrorResponse(
        res,
        { message: "Start date and end date are required" },
        400
      );
    }

    const result = await loanService.filterLoanSchedule(
      startDate as string,
      endDate as string,
      caseNo as string | undefined
    );

    sendSuccessResponse(
      res,
      result,
      "Filtered loan schedules fetched successfully"
    );
  } catch (error: any) {
    logger.error({ err: error }, "Error filtering loan schedules");
    sendErrorResponse(res, error, 500);
  }
};

export const downloadLoanCSV = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const { startDate, endDate, caseNo } = req.query;

    if (!startDate || !endDate) {
      sendErrorResponse(
        res,
        { message: "Start date and end date are required" },
        400
      );
      return;
    }

    const csv = await loanService.generateLoanCSV(
      startDate as string,
      endDate as string,
      caseNo as string
    );

    res.header("Content-Type", "text/csv");
    res.attachment("loan_schedule_export.csv");
    await logSystemActivity("export_downloaded", `Loan schedule CSV downloaded (${startDate} to ${endDate}${caseNo ? `, case ${caseNo}` : ""})`);
    res.send(csv);
  } catch (error: any) {
    logger.error({ err: error }, "CSV Download Error");
    sendErrorResponse(res, error, 500);
  }
};

export const uploadTransactions = async (req: Request, res: Response) => {
  try {
    if (!req.file?.buffer) {
      return sendErrorResponse(
        res,
        { message: "File is required" },
        STATUS_CODES.BAD_REQUEST
      );
    }

    const workbook = XLSX.read(req.file.buffer, { type: "buffer", cellDates: true });
    const sheetName = workbook.SheetNames[0];
    const data = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName]);

    await loanService.processTransactionData(data);
    await logSystemActivity("nach_file_uploaded", `NACH file "${req.file.originalname}" uploaded — ${data.length} row(s)`);

    sendSuccessResponse(
      res,
      {},
      "Transactions uploaded and saved successfully"
    );
  } catch (error: any) {
    logger.error({ err: error }, "Error processing file");
    sendErrorResponse(
      res,
      error.message || "Internal Server Error",
      STATUS_CODES.INTERNAL_SERVER_ERROR
    );
  }
};

export const getUploadedTransactions = async (req: Request, res: Response) => {
  try {
    const transactions = await Transaction.find({}, { __v: 0, updatedAt: 0 }).lean();

    const caseNos = [
      ...new Set(transactions.map((t) => t.caseNo || t.Transaction_Reference)),
    ];
    const [loans, schedules] = await Promise.all([
      Loan.find(
        { caseNo: { $in: caseNos } },
        { caseNo: 1, name: 1 }
      ).lean(),
      LoanSchedule.find(
        { caseNo: { $in: caseNos } },
        { caseNo: 1, voucherId: 1, voucherDate: 1, status: 1 }
      )
        .sort({ voucherDate: 1 })
        .lean(),
    ]);

    // Every transaction for a case shares that case's loan/schedule — key
    // them by caseNo instead of duplicating the (often 20+ row) schedule
    // list onto each of the potentially thousands of transaction rows.
    const loanByCase: Record<string, { name?: string }> = {};
    loans.forEach((loan) => {
      loanByCase[loan.caseNo] = { name: loan.name };
    });

    const schedulesByCase: Record<string, any[]> = {};
    schedules.forEach((schedule) => {
      const caseNo = schedule.caseNo as string;
      if (!schedulesByCase[caseNo]) schedulesByCase[caseNo] = [];
      schedulesByCase[caseNo].push(schedule);
    });

    sendSuccessResponse(
      res,
      { transactions, loans: loanByCase, schedules: schedulesByCase },
      "Transactions fetched successfully"
    );
  } catch (error: any) {
    logger.error({ err: error }, "Error fetching transactions");
    sendErrorResponse(
      res,
      error.message || "Internal Server Error",
      STATUS_CODES.INTERNAL_SERVER_ERROR
    );
  }
};

export const updateLedgerBalance = async (req: Request, res: Response) => {
  try {
    const { caseNo, amount, otherCharges, paymentMode, remarks, date } = req.body;

    if (!caseNo || typeof amount !== "number" || !paymentMode) {
      return sendErrorResponse(
        res,
        { message: "caseNo, amount, and paymentMode are required." },
        400
      );
    }

    const result = await loanService.addAmountToLedger(
      caseNo,
      amount,
      otherCharges,
      paymentMode,
      remarks,
      date ? new Date(date) : undefined
    );

    if (!result.success) {
      return sendErrorResponse(
        res,
        { message: result.message ?? "Unknown error" },
        404
      );
    }

    return sendSuccessResponse(
      res,
      { ledgerBalance: result.ledgerBalance },
      "Ledger updated and transaction logged.",
      200
    );
  } catch (error: any) {
    logger.error({ err: error }, "Error in ledger update");
    return sendErrorResponse(
      res,
      error.message || "Internal Server Error",
      500
    );
  }
};

export const bulkLedgerUpload = async (req: Request, res: Response) => {
  try {
    const file = req.file;

    if (!file) {
      return sendErrorResponse(res, { message: "File is required." }, 400);
    }

    const results: any[] = [];
    const ext = file.originalname.split(".").pop()?.toLowerCase();

    if (ext === "xlsx" || ext === "xls") {
      const workbook = XLSX.read(file.buffer, { type: "buffer", cellDates: true });
      // Read every sheet/tab, not just the first — bulk sheets are sometimes
      // split across multiple tabs and rows beyond the first tab were being
      // silently dropped.
      for (const sheetName of workbook.SheetNames) {
        const sheet = workbook.Sheets[sheetName];
        expandSheetRange(sheet);
        // blankrows defaults to false in SheetJS, which silently drops any
        // row it considers "blank" with no way to see it happened — force
        // it to true so every row in the sheet's range is accounted for.
        const rows: any[] = XLSX.utils.sheet_to_json(sheet, {
          raw: false,
          defval: "",
          blankrows: true,
        });
        // raw:false renders a real date cell using its display format, so a
        // cell formatted dd/mm/yyyy arrives as "14/08/2025" and gets misread
        // as M/D. Use the cell's actual date value instead.
        const rawRows: any[] = XLSX.utils.sheet_to_json(sheet, {
          raw: true,
          defval: "",
          blankrows: true,
        });
        rows.forEach((row, i) => {
          const cell = rawRows[i]?.date;
          if (cell instanceof Date && !isNaN(cell.getTime())) {
            row.date = excelCellToLocalDay(cell);
          }
        });
        results.push(...rows);
      }
    } else {
      await new Promise<void>((resolve, reject) => {
        bufferToStream(file.buffer)
          .pipe(csv())
          .on("data", (data) => results.push(data))
          .on("end", resolve)
          .on("error", reject);
      });
    }

    let successCount = 0;
    let failureCount = 0;
    let failures: string[] = [];

    // Group by caseNo so payments for the same case are applied in order
    // (ledgerBalance is a read-modify-write, so same-case rows must stay
    // sequential to avoid lost updates); different cases run concurrently.
    const grouped = new Map<string, any[]>();
    for (const record of results) {
      // csv-parser stuffs any columns beyond the header into numeric "_N"
      // keys. That only happens when a row has more fields than the header
      // — almost always a stray/unescaped quote earlier in the CSV that
      // swallowed the rest of the file into one row. Reject it loudly
      // instead of silently saving a garbage transaction from column 1.
      const hasOverflowColumns = Object.keys(record).some((k) =>
        /^_\d+$/.test(k)
      );
      if (hasOverflowColumns) {
        failureCount++;
        failures.push(
          `Malformed row (likely an unescaped quote earlier in the CSV merged extra rows into this one): ${JSON.stringify(
            record
          ).slice(0, 200)}...`
        );
        continue;
      }

      const caseNo = record.caseNo?.trim();
      const amount = parseFloat(record.amount);

      if (!caseNo || isNaN(amount)) {
        failureCount++;
        failures.push(`Invalid data: ${JSON.stringify(record)}`);
        continue;
      }

      if (!grouped.has(caseNo)) grouped.set(caseNo, []);
      grouped.get(caseNo)!.push(record);
    }

    const processCaseGroup = async (caseNo: string, records: any[]) => {
      for (const record of records) {
        const amount = parseFloat(record.amount);
        const otherCharges = parseFloat(record.otherCharges || "0");
        const remarks = record.remarks;
        const paymentMode = record.paymentMode?.trim() || "Cash";
        const rawDate = record.date instanceof Date ? record.date : String(record.date ?? "").trim();
        const date = rawDate ? parseMDYYYY(rawDate) : undefined;
        // A date that was given but can't be read used to fall back to the
        // upload time silently. Reject the row instead.
        if (rawDate && !date) {
          failureCount++;
          failures.push(`${caseNo}: invalid date "${rawDate}" — ${BULK_LEDGER_DATE_HINT}`);
          continue;
        }

        try {
          const result = await loanService.addAmountToLedger(
            caseNo,
            amount,
            otherCharges,
            paymentMode,
            remarks,
            date
          );

          if (result.success) successCount++;
          else {
            failureCount++;
            failures.push(`${caseNo}: ${result.message}`);
          }
        } catch (err: any) {
          failureCount++;
          failures.push(`${caseNo}: ${err.message || "Failed to process row"}`);
        }
      }
    };

    const caseEntries = Array.from(grouped.entries());
    const CONCURRENCY = 20;
    for (let i = 0; i < caseEntries.length; i += CONCURRENCY) {
      const batch = caseEntries.slice(i, i + CONCURRENCY);
      await Promise.all(
        batch.map(([caseNo, records]) => processCaseGroup(caseNo, records))
      );
    }

    await logSystemActivity(
      "bulk_ledger_uploaded",
      `Bulk receipt file "${req.file?.originalname ?? ""}" uploaded — ${successCount} case(s) updated, ${failureCount} failed`
    );
    return sendSuccessResponse(
      res,
      { totalRows: results.length, successCount, failureCount, failures },
      "Bulk ledger upload processed.",
      200
    );
  } catch (error: any) {
    logger.error({ err: error }, "Bulk upload error");
    return sendErrorResponse(
      res,
      error.message || "Internal server error",
      500
    );
  }
};

export const getInstallmentsByCaseNo = async (req: Request, res: Response) => {
  try {
    const { caseNo } = req.params;

    const loan = await Loan.findOne({ caseNo });

    if (!loan) {
      return sendErrorResponse(
        res,
        { message: "Loan data not found for this case number" },
        STATUS_CODES.NOT_FOUND
      );
    }

    const [allInstallments, transactions] = await Promise.all([
      LoanSchedule.find({ caseNo }).sort({ voucherDate: 1 }),
      Transaction.find({ caseNo }).sort({ date: 1 }),
    ]);
    const installments = loanService.visibleSchedules(allInstallments, loan);

    if (!installments || installments.length === 0) {
      return sendErrorResponse(
        res,
        { message: "No installment data found for this case number" },
        STATUS_CODES.NOT_FOUND
      );
    }
    const { loanAmount = 0, annualInterest = 0, tenure = 0, startDate } = loan;
    const { stock, totalInstallments, mergedList } = buildInstallmentLedger(
      loan,
      installments,
      transactions
    );

    return sendSuccessResponse(
      res,
      {
        caseNo,
        loanAmount,
        annualInterest,
        tenure,
        startDate,
        stock,
        totalInstallments,
        mergedList,
      },
      "Merged list calculated successfully"
    );
  } catch (error: any) {
    logger.error({ err: error }, "Error");
    return sendErrorResponse(res, error, STATUS_CODES.INTERNAL_SERVER_ERROR);
  }
};

// GET /loans-master-export?prefix=MG|MC|MGreen — one .xlsx for that dealer
// line, one sheet per case (details, installment chart, amort chart).
export const downloadMasterExport = async (req: Request, res: Response) => {
  try {
    const prefix = resolveCasePrefix(req.query.prefix);
    if (!prefix) {
      return sendErrorResponse(
        res,
        { message: "prefix must be one of MG, MC, MGreen, Chomu_Tranch_" },
        STATUS_CODES.BAD_REQUEST
      );
    }

    const { buffer, caseCount } = await generateMasterExport(prefix);
    if (caseCount === 0) {
      return sendErrorResponse(
        res,
        { message: `No ${prefix} cases found` },
        STATUS_CODES.NOT_FOUND
      );
    }

    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    res.attachment(`${prefix}_Master_Export_${stamp}.xlsx`);
    await logSystemActivity("export_downloaded", `${prefix} master export downloaded (${caseCount} cases)`);
    res.send(buffer);
  } catch (error: any) {
    logger.error({ err: error }, "Master export error");
    return sendErrorResponse(res, error, STATUS_CODES.INTERNAL_SERVER_ERROR);
  }
};

// GET /loans/:caseNo/amort-export — one case, case details + amort chart.
export const downloadCaseAmortExport = async (req: Request, res: Response) => {
  try {
    const { caseNo } = req.params;
    const result = await generateCaseAmortExport(caseNo);
    if (!result) {
      return sendErrorResponse(res, { message: "Loan not found" }, STATUS_CODES.NOT_FOUND);
    }
    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    res.attachment(`${caseNo}_Amort_Chart.xlsx`);
    await logCaseActivity(caseNo as string, "amort_exported", "Amort chart downloaded (Excel)");
    res.send(result.buffer);
  } catch (error: any) {
    logger.error({ err: error }, "Case amort export error");
    return sendErrorResponse(res, error, STATUS_CODES.INTERNAL_SERVER_ERROR);
  }
};

export const runCronJob = async (req: Request, res: Response) => {
  try {
    const result = await loanService.processDueInstallments();
    const message = result.alreadyRunning
      ? "Due-installment job is already running elsewhere; skipped."
      : `Cron done. Processed: ${result.processed}, Skipped: ${result.skipped}`;
    sendSuccessResponse(res, result, message);
  } catch (error: any) {
    logger.error({ err: error }, "Cron error");
    sendErrorResponse(res, error.message || "Cron failed", STATUS_CODES.INTERNAL_SERVER_ERROR);
  }
};

export const getCaseRemarks = async (req: Request, res: Response) => {
  try {
    const { caseNo } = req.params;
    const remarks = await CaseRemark.find({ caseNo }).sort({ createdAt: -1 });
    return sendSuccessResponse(res, remarks, "Case remarks fetched successfully");
  } catch (error: any) {
    logger.error({ err: error }, "Error fetching case remarks");
    return sendErrorResponse(res, error.message || "Internal Server Error", 500);
  }
};

export const addCaseRemark = async (req: Request, res: Response) => {
  try {
    const { caseNo } = req.params;
    const { text } = req.body;

    if (!text || !text.trim()) {
      return sendErrorResponse(res, { message: "Remark text is required." }, 400);
    }

    const loan = await Loan.findOne({ caseNo });
    if (!loan) {
      return sendErrorResponse(res, { message: `Case ${caseNo} not found.` }, 404);
    }

    const remark = await CaseRemark.create({ caseNo, text: text.trim() });
    await logCaseActivity(caseNo as string, "remark_added", `Remark added: "${text.trim()}"`);
    return sendSuccessResponse(res, remark, "Remark added successfully", STATUS_CODES.CREATED);
  } catch (error: any) {
    logger.error({ err: error }, "Error adding case remark");
    return sendErrorResponse(res, error.message || "Internal Server Error", 500);
  }
};

export const deleteCaseRemark = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const remark = await CaseRemark.findByIdAndDelete(id);
    if (!remark) {
      return sendErrorResponse(res, { message: "Remark not found." }, 404);
    }
    await logCaseActivity(remark.caseNo, "remark_deleted", `Remark deleted: "${remark.text}"`);
    return sendSuccessResponse(res, {}, "Remark deleted successfully");
  } catch (error: any) {
    logger.error({ err: error }, "Error deleting case remark");
    return sendErrorResponse(res, error.message || "Internal Server Error", 500);
  }
};

export const getCaseActivity = async (req: Request, res: Response) => {
  try {
    const { caseNo } = req.params;
    const activity = await CaseActivity.find({ caseNo, deletedCaseId: { $exists: false } }).sort({ createdAt: -1 });
    return sendSuccessResponse(res, activity, "Case activity fetched successfully");
  } catch (error: any) {
    logger.error({ err: error }, "Error fetching case activity");
    return sendErrorResponse(res, error.message || "Internal Server Error", 500);
  }
};

export const transferLedgerBalance = async (req: Request, res: Response) => {
  try {
    const { fromCaseNo, toCaseNo, amount, remarks, date } = req.body;

    if (!fromCaseNo || !toCaseNo || typeof amount !== "number") {
      return sendErrorResponse(
        res,
        { message: "fromCaseNo, toCaseNo, and amount are required." },
        400
      );
    }

    const result = await loanService.transferLedgerBalance(
      fromCaseNo,
      toCaseNo,
      amount,
      remarks,
      date ? new Date(date) : undefined
    );

    if (!result.success) {
      return sendErrorResponse(res, { message: result.message as string }, 400);
    }

    return sendSuccessResponse(
      res,
      { fromLedgerBalance: result.fromLedgerBalance, toLedgerBalance: result.toLedgerBalance },
      "Ledger balance transferred successfully.",
      200
    );
  } catch (error: any) {
    logger.error({ err: error }, "Error transferring ledger balance");
    return sendErrorResponse(
      res,
      error.message || "Internal Server Error",
      500
    );
  }
};

export const deleteTransaction = async (req: Request, res: Response) => {
  try {
    const { id } = req.params as { id: string };

    const result = await loanService.deleteTransaction(id);

    if (!result.success) {
      return sendErrorResponse(res, { message: result.message as string }, 404);
    }

    return sendSuccessResponse(
      res,
      {},
      "Transaction deleted and rolled back successfully.",
      200
    );
  } catch (error: any) {
    logger.error({ err: error }, "Error deleting transaction");
    return sendErrorResponse(
      res,
      error.message || "Internal Server Error",
      500
    );
  }
};

export const foreclosureLoan = async (req: Request, res: Response) => {
  try {
    const { caseNo } = req.params;
    const { charges, paymentMode, remarks, foreclosureDate, amount } = req.body;

    let receivedAmount: number | undefined;
    if (amount !== undefined && amount !== null && String(amount).trim() !== "") {
      receivedAmount = Number(amount);
      if (!Number.isFinite(receivedAmount) || receivedAmount < 0) {
        return sendErrorResponse(res, { message: "Invalid foreclosure amount." }, 400);
      }
    }

    let closeDate: Date | undefined;
    if (foreclosureDate) {
      if (!isYmd(String(foreclosureDate))) {
        return sendErrorResponse(res, { message: "Invalid foreclosure date." }, 400);
      }
      if (String(foreclosureDate) > istYmd(new Date())) {
        return sendErrorResponse(res, { message: "Foreclosure date cannot be in the future." }, 400);
      }
      closeDate = istDayStart(String(foreclosureDate));
    }

    const result = await loanService.foreclosureLoan(
      caseNo,
      Number(charges) || 0,
      paymentMode || "Cash",
      typeof remarks === "string" ? remarks.trim() || undefined : undefined,
      closeDate,
      receivedAmount
    );

    if (!result.success) {
      return sendErrorResponse(res, { message: result.message as string }, 400);
    }

    return sendSuccessResponse(
      res,
      { payoffAmount: result.payoffAmount, loan: result.loan },
      "Loan foreclosed successfully.",
      200
    );
  } catch (error: any) {
    logger.error({ err: error }, "Error foreclosing loan");
    return sendErrorResponse(res, error.message || "Internal Server Error", 500);
  }
};

export const unforecloseLoan = async (req: Request, res: Response) => {
  try {
    const { caseNo } = req.params;

    const result = await loanService.unforecloseLoan(caseNo);

    if (!result.success) {
      return sendErrorResponse(res, { message: result.message as string }, 400);
    }

    return sendSuccessResponse(res, { loan: result.loan }, "Foreclosure undone.", 200);
  } catch (error: any) {
    logger.error({ err: error }, "Error undoing foreclosure");
    return sendErrorResponse(res, error.message || "Internal Server Error", 500);
  }
};

export const foreclosureLoansBulk = async (req: Request, res: Response) => {
  try {
    const { caseNos } = req.body;
    if (!Array.isArray(caseNos) || caseNos.length === 0) {
      return sendErrorResponse(res, { message: "caseNos array is required." }, STATUS_CODES.BAD_REQUEST);
    }

    const result = await loanService.foreclosureLoansBulk(caseNos);

    return sendSuccessResponse(
      res,
      result,
      `Foreclosed ${result.successCaseNos.length} of ${caseNos.length} case(s).`,
      200
    );
  } catch (error: any) {
    logger.error({ err: error }, "Bulk foreclosure error");
    return sendErrorResponse(res, error.message || "Internal Server Error", 500);
  }
};


export const updateLoanDetails = async (req: Request, res: Response) => {
  try {
    const { caseNo } = req.params as { caseNo: string };
    const { reason, ...updates } = req.body || {};

    const result = await loanService.updateLoanDetails(
      caseNo,
      updates,
      typeof reason === "string" && reason.trim() ? reason.trim() : undefined
    );

    if (!result.success) {
      const status = result.message?.includes("not found") ? STATUS_CODES.NOT_FOUND : STATUS_CODES.BAD_REQUEST;
      return sendErrorResponse(res, { message: result.message as string }, status);
    }

    return sendSuccessResponse(
      res,
      { loan: result.loan, caseNo: result.caseNo, changes: result.changes },
      "Case updated successfully."
    );
  } catch (error: any) {
    logger.error({ err: error }, "Error updating case");
    return sendErrorResponse(res, { message: error.message || "Internal Server Error" }, 500);
  }
};

export const editTransaction = async (req: Request, res: Response) => {
  try {
    const { id } = req.params as { id: string };
    const { amount, otherCharges, paymentMode, remarks, date } = req.body;

    const result = await loanService.editTransaction(id, {
      amount,
      otherCharges,
      paymentMode,
      remarks,
      date: date ? new Date(date) : undefined,
    });

    if (!result.success) {
      return sendErrorResponse(res, { message: result.message as string }, 404);
    }

    return sendSuccessResponse(
      res,
      { ledgerBalance: result.ledgerBalance },
      "Transaction edited and updated successfully.",
      200
    );
  } catch (error: any) {
    logger.error({ err: error }, "Error editing transaction");
    return sendErrorResponse(
      res,
      error.message || "Internal Server Error",
      500
    );
  }
};

// ---- NOC letter + Form 35 -------------------------------------------------

export const getNocSettings = async (_req: Request, res: Response) => {
  try {
    const values = await nocService.getNocSettings();
    return sendSuccessResponse(res, { values, defaults: nocService.NOC_DEFAULTS }, "NOC settings fetched");
  } catch (error: any) {
    logger.error({ err: error }, "NOC settings fetch error");
    return sendErrorResponse(res, { message: error.message || "Internal Server Error" }, STATUS_CODES.INTERNAL_SERVER_ERROR);
  }
};

export const updateNocSettings = async (req: Request, res: Response) => {
  try {
    const { values, error } = nocService.validateNocSettings(req.body);
    if (!values) return sendErrorResponse(res, { message: error as string }, STATUS_CODES.BAD_REQUEST);
    const saved = await nocService.saveNocSettings(values, (req as any).user?.email);
    await logSystemActivity("noc_settings_updated", `NOC format changed — ${Object.keys(values).join(", ")}`);
    return sendSuccessResponse(res, { values: saved }, "NOC settings saved");
  } catch (error: any) {
    logger.error({ err: error }, "NOC settings save error");
    return sendErrorResponse(res, { message: error.message || "Internal Server Error" }, STATUS_CODES.INTERNAL_SERVER_ERROR);
  }
};

export const resetNocSettings = async (_req: Request, res: Response) => {
  try {
    const values = await nocService.resetNocSettings();
    await logSystemActivity("noc_settings_reset", "NOC format reset to defaults");
    return sendSuccessResponse(res, { values }, "NOC settings reset to defaults");
  } catch (error: any) {
    logger.error({ err: error }, "NOC settings reset error");
    return sendErrorResponse(res, { message: error.message || "Internal Server Error" }, STATUS_CODES.INTERNAL_SERVER_ERROR);
  }
};

// GET: preview only (issues nothing); ?copy=duplicate previews the duplicate.
// POST .../noc/issue { copy: "original" | "duplicate" }: records a download
// of the copy the user picked and returns it.
const copyIsDuplicate = (copy: unknown) => copy === "duplicate";
export const getLoanNoc = (req: Request, res: Response) =>
  sendNoc(res, () => nocService.buildNoc(req.params.caseNo as string, copyIsDuplicate(req.query.copy)));
export const issueLoanNoc = (req: Request, res: Response) => {
  const copy = req.body?.copy;
  if (copy !== "original" && copy !== "duplicate") {
    return sendErrorResponse(res, { message: 'copy must be "original" or "duplicate".' }, STATUS_CODES.BAD_REQUEST);
  }
  return sendNoc(res, () => nocService.issueNoc(req.params.caseNo as string, copyIsDuplicate(copy)));
};

const sendNoc = async (
  res: Response,
  load: () => ReturnType<typeof nocService.buildNoc> | ReturnType<typeof nocService.issueNoc>
) => {
  try {
    const noc = await load();
    if (!noc) return sendErrorResponse(res, { message: "Loan not found" }, STATUS_CODES.NOT_FOUND);
    if ("originalTaken" in noc) {
      const on = noc.originalIssuedAt ? ` on ${istYmd(noc.originalIssuedAt)}` : "";
      return sendErrorResponse(
        res,
        { message: `The original NOC was already downloaded${on}. Download the Duplicate instead.` },
        STATUS_CODES.CONFLICT
      );
    }
    if ("notEligible" in noc) {
      return sendErrorResponse(
        res,
        { message: "NOC is available only for closed or foreclosed cases." },
        STATUS_CODES.BAD_REQUEST
      );
    }
    return sendSuccessResponse(res, noc, "NOC fetched");
  } catch (error: any) {
    logger.error({ err: error }, "NOC fetch error");
    return sendErrorResponse(res, { message: error.message || "Internal Server Error" }, STATUS_CODES.INTERNAL_SERVER_ERROR);
  }
};
