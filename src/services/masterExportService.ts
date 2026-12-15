import ExcelJS from "exceljs";
import { Loan } from "../models/loanModel";
import { LoanSchedule } from "../models/LoanSchedule";
import Transaction from "../models/Transaction";
import { parseDDMMYYYY } from "../helper";
import { casePrefixQuery } from "./loanService";

// ---------------------------------------------------------------------------
// Installment chart ("ledger") — shared by the case page's Installment Chart
// (GET /installments/:caseNo) and the master export, so both always agree.
// ---------------------------------------------------------------------------

export interface InstallmentLedgerRow {
  // "foreclosure": the payoff transaction a foreclosure logged. Always the
  // last row, and not editable/deletable as a plain payment (undo the
  // foreclosure instead).
  type: "finance" | "installment" | "txn" | "foreclosure";
  instId?: any;
  txnId?: any;
  date: any;
  narration: string;
  status?: string;
  stockOS: string;
  instDue: number;
  received: number;
  remarks?: string;
  uiColor: "gray" | "green" | "yellow" | "blue" | "red";
  balance: string;
}

// installments must be sorted by voucherDate and transactions by date
// (ascending): rows sharing a date keep that relative order.
export const buildInstallmentLedger = (
  loan: any,
  installments: any[],
  transactions: any[]
) => {
  const caseNo = loan.caseNo;
  const loanAmount = loan.loanAmount ?? 0;
  const annualInterest = loan.annualInterest ?? 0;
  const tenure = loan.tenure ?? 0;

  const r = annualInterest / 12 / 100;
  const EMI =
    (loanAmount * r * Math.pow(1 + r, tenure)) /
    (Math.pow(1 + r, tenure) - 1);

  const totalPayable = EMI * tenure;
  const annualInterestAmount = totalPayable - loanAmount;
  const stock = loanAmount + annualInterestAmount;
  const filteredInstallments = installments.filter(
    (inst) => inst.status === "Paid" || inst.status === "Due"
  );

  const merged: Omit<InstallmentLedgerRow, "balance">[] = [];
  merged.push({
    type: "finance",
    date: loan.startDate,
    narration: `Amount Financed Case No ${caseNo}`,
    stockOS: stock.toFixed(2),
    instDue: 0,
    received: 0,
    uiColor: "gray",
  });

  filteredInstallments.forEach((inst) => {
    const stockOSValue =
      Number(inst.principalDue || 0) +
      Number(inst.futureUnearnedInterestLoanSchedule || 0);

    merged.push({
      type: "installment",
      instId: inst._id,
      date: inst.voucherDate,
      narration: "EMI Installment",
      status: inst.status,
      stockOS: stockOSValue.toFixed(2),
      instDue: Number(inst.emi || 0),
      received: 0,
      uiColor: inst.status === "Paid" ? "green" : "yellow",
    });
  });

  const foreclosureTxnId =
    loan.status === "foreclosed" && loan.foreclosureTransactionId
      ? String(loan.foreclosureTransactionId)
      : null;
  let foreclosureRow: Omit<InstallmentLedgerRow, "balance"> | null = null;

  transactions.forEach((txn: any) => {
    if (foreclosureTxnId && String(txn._id) === foreclosureTxnId) {
      foreclosureRow = {
        type: "foreclosure",
        txnId: txn._id,
        date: loan.foreclosureDate || txn.date,
        narration: `Foreclosed (${txn.paymentMode || "Cash"})`,
        status: "Foreclosed",
        stockOS: "0.00",
        instDue: 0,
        remarks: txn.remarks,
        received: Number(txn.amount ?? loan.foreclosureAmount ?? 0),
        uiColor: "red",
      };
      return;
    }
    merged.push({
      type: "txn",
      txnId: txn._id,
      // NACH transactions carry the real payment date in Value_Date
      // ("DD/MM/YYYY"); txn.date is just when the row was uploaded.
      date: parseDDMMYYYY(txn.Value_Date) || txn.date,
      narration: txn.paymentMode,
      stockOS: stock.toFixed(2),
      instDue: 0,
      remarks: txn.remarks,
      received: Number(txn.amount || 0),
      uiColor: "blue",
    });
  });

  merged.sort(
    (a, b) => new Date(a.date).getTime() - new Date(b.date).getTime()
  );
  // The foreclosure settles the case: it is always the final entry.
  if (foreclosureRow) merged.push(foreclosureRow);

  let runningBalance = 0;
  const mergedList: InstallmentLedgerRow[] = merged.map((row) => {
    runningBalance =
      runningBalance + Number(row.received || 0) - Number(row.instDue || 0);
    return { ...row, balance: runningBalance.toFixed(2) };
  });

  return {
    stock,
    totalInstallments: filteredInstallments.length,
    mergedList,
  };
};

// ---------------------------------------------------------------------------
// Master export: one workbook per dealer line, one sheet per case.
// ---------------------------------------------------------------------------

export const CASE_PREFIXES = ["MG", "MC", "MGreen", "Chomu_Tranch_"] as const;
export type CasePrefix = (typeof CASE_PREFIXES)[number];

export const resolveCasePrefix = (raw: unknown): CasePrefix | undefined => {
  const v = String(raw ?? "").trim().toLowerCase();
  return CASE_PREFIXES.find((p) => p.toLowerCase() === v);
};

const LAST_COL = 10; // A..J — the installment chart is the widest table
const COL_WIDTHS = [7, 16, 30, 14, 14, 14, 14, 14, 8, 34];
const MONEY = "#,##0.00";
const DATE = "dd/mm/yyyy";

const FILL = {
  title: "FF1E3A8A",
  section: "FF2563EB",
  header: "FFE5E7EB",
  label: "FFF3F4F6",
  gray: "FFF3F4F6",
  green: "FFDCFCE7",
  yellow: "FFFEF9C3",
  blue: "FFDBEAFE",
  red: "FFFEE2E2",
};

const solid = (argb: string): ExcelJS.Fill => ({
  type: "pattern",
  pattern: "solid",
  fgColor: { argb },
});

const thin: Partial<ExcelJS.Borders> = {
  top: { style: "thin", color: { argb: "FFD1D5DB" } },
  left: { style: "thin", color: { argb: "FFD1D5DB" } },
  bottom: { style: "thin", color: { argb: "FFD1D5DB" } },
  right: { style: "thin", color: { argb: "FFD1D5DB" } },
};

// Dates are stored as local midnight on an IST server, or UTC midnight on a
// UTC one; the app shows them in the browser's IST. Pin the IST calendar day
// so a cell never lands on the previous day whatever the server's timezone.
const toExcelDate = (value: any): Date | null => {
  if (!value) return null;
  const t = new Date(value).getTime();
  if (isNaN(t)) return null;
  const ist = new Date(t + 330 * 60 * 1000);
  return new Date(
    Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate())
  );
};

const num = (v: any): number | null => {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  return isNaN(n) ? null : n;
};

const text = (v: any): string => {
  if (v === undefined || v === null) return "";
  return String(v).trim();
};

// Excel sheet names: max 31 chars, no \ / ? * [ ] :, unique per workbook.
const sheetNameFor = (caseNo: string, used: Set<string>): string => {
  const base = (text(caseNo) || "Case").replace(/[\\/?*[\]:]/g, "-").slice(0, 31);
  let name = base;
  for (let i = 2; used.has(name.toLowerCase()); i++) {
    const suffix = ` (${i})`;
    name = base.slice(0, 31 - suffix.length) + suffix;
  }
  used.add(name.toLowerCase());
  return name;
};

// Amort rows a foreclosure closed out (status "Foreclosed") are listed like
// on the case page: greyed and struck through, and left out of the totals.
const isInactive = (s: any) => s.status === "Foreclosed";
const styleInactiveRow = (r: ExcelJS.Row, cols: number) => {
  for (let c = 1; c <= cols; c++) {
    const cell = r.getCell(c);
    cell.font = { color: { argb: "FF9CA3AF" }, strike: true };
    cell.fill = solid(FILL.gray);
  }
};

const sectionRow = (ws: ExcelJS.Worksheet, title: string) => {
  const row = ws.addRow([title]);
  ws.mergeCells(row.number, 1, row.number, LAST_COL);
  row.height = 20;
  const cell = row.getCell(1);
  cell.font = { bold: true, color: { argb: "FFFFFFFF" }, size: 11 };
  cell.fill = solid(FILL.section);
  cell.alignment = { vertical: "middle" };
};

const headerRow = (ws: ExcelJS.Worksheet, headers: string[]) => {
  const row = ws.addRow(headers);
  row.eachCell((cell) => {
    cell.font = { bold: true };
    cell.fill = solid(FILL.header);
    cell.border = thin;
    cell.alignment = { horizontal: "center", vertical: "middle", wrapText: true };
  });
};

type DetailValue = { v: any; fmt?: string };
type Detail = [string, DetailValue];

// Writes label/value pairs three to a row: label A:B, value C | label D:E,
// value F:G | label H:I, value J.
const PAIR_SLOTS: [number, number, number, number][] = [
  [1, 2, 3, 3],
  [4, 5, 6, 7],
  [8, 9, 10, 10],
];

const detailsBlock = (ws: ExcelJS.Worksheet, details: Detail[]) => {
  for (let i = 0; i < details.length; i += 3) {
    const row = ws.addRow([]);
    const r = row.number;
    details.slice(i, i + 3).forEach(([label, value], j) => {
      const [l1, l2, v1, v2] = PAIR_SLOTS[j];
      if (l2 > l1) ws.mergeCells(r, l1, r, l2);
      if (v2 > v1) ws.mergeCells(r, v1, r, v2);

      const lc = row.getCell(l1);
      lc.value = label;
      lc.font = { bold: true, color: { argb: "FF374151" } };
      lc.fill = solid(FILL.label);
      lc.border = thin;

      const vc = row.getCell(v1);
      vc.value = value.v === undefined || value.v === "" ? null : value.v;
      if (value.fmt) vc.numFmt = value.fmt;
      vc.alignment = { horizontal: "left" };
      vc.border = thin;
    });
  }
};

const fullWidthDetail = (ws: ExcelJS.Worksheet, label: string, value: string) => {
  const row = ws.addRow([]);
  const r = row.number;
  ws.mergeCells(r, 1, r, 2);
  ws.mergeCells(r, 3, r, LAST_COL);
  const lc = row.getCell(1);
  lc.value = label;
  lc.font = { bold: true, color: { argb: "FF374151" } };
  lc.fill = solid(FILL.label);
  lc.border = thin;
  const vc = row.getCell(3);
  vc.value = value || null;
  vc.alignment = { wrapText: true, vertical: "top" };
  vc.border = thin;
};

const writeCaseSheet = (
  ws: ExcelJS.Worksheet,
  loan: any,
  schedule: any[],
  transactions: any[],
  amortOnly = false // single-case amort download: no totals, no installment chart
) => {
  COL_WIDTHS.forEach((w, i) => (ws.getColumn(i + 1).width = w));
  ws.pageSetup = {
    orientation: "landscape",
    fitToPage: true,
    fitToWidth: 1,
    fitToHeight: 0,
    paperSize: 9, // A4
  };

  // ---- Title ----
  const title = ws.addRow([
    `Case No: ${text(loan.caseNo)}   —   ${text(loan.name)}`,
  ]);
  ws.mergeCells(title.number, 1, title.number, LAST_COL);
  title.height = 24;
  title.getCell(1).font = { bold: true, size: 14, color: { argb: "FFFFFFFF" } };
  title.getCell(1).fill = solid(FILL.title);
  title.getCell(1).alignment = { vertical: "middle" };
  ws.addRow([]);

  // ---- Case details ----
  const paid = schedule.filter((s) => s.status === "Paid").length;
  const due = schedule.filter((s) => s.status === "Due").length;
  const pending = schedule.filter((s) => s.status === "Pending").length;
  const foreclosedCount = schedule.filter(isInactive).length;
  const active = schedule.filter((s) => !isInactive(s));
  const totalEMI = active.reduce((s, x) => s + (x.emi || 0), 0);
  const totalInterest = active.reduce((s, x) => s + (x.interestAmt || 0), 0);
  const totalPrincipal = active.reduce(
    (s, x) => s + (x.principalReduction || 0),
    0
  );
  const contact = Array.isArray(loan.contactNo)
    ? loan.contactNo.filter((c: any) => c !== null && c !== undefined).join(", ")
    : text(loan.contactNo);

  sectionRow(ws, "CASE DETAILS");
  const details: Detail[] = [
    ["Case No", { v: text(loan.caseNo) }],
    ["Customer Name", { v: text(loan.name) }],
    ["Status", { v: loan.status === "foreclosed" ? "Foreclosed" : "Active" }],
    ["Contact", { v: contact }],
    ["Loan Amount", { v: num(loan.loanAmount), fmt: MONEY }],
    ["Tenure", { v: loan.tenure ? `${loan.tenure} months` : "" }],
    ["Annual Interest", { v: loan.annualInterest != null ? `${loan.annualInterest}%` : "" }],
    ["Start Date", { v: toExcelDate(loan.startDate), fmt: DATE }],
    ["EMI Date", { v: toExcelDate(loan.emiDate), fmt: DATE }],
    ["UMRN", { v: text(loan.umrnNo) || "Not Available" }],
    ["Ledger Balance", { v: num(loan.ledgerBalance ?? 0), fmt: MONEY }],
    ["Principal Outstanding", { v: num(loan.principalOutstands), fmt: MONEY }],
    ["Future Unearned Int.", { v: num(loan.futureUnearnedInterest), fmt: MONEY }],
    ...(amortOnly
      ? []
      : ([
          ["Total EMI", { v: totalEMI, fmt: MONEY }],
          ["Total Interest", { v: totalInterest, fmt: MONEY }],
          ["Total Principal", { v: totalPrincipal, fmt: MONEY }],
        ] as Detail[])),
    foreclosedCount > 0
      ? ["EMIs Paid / Due / Pending / Foreclosed", { v: `${paid} / ${due} / ${pending} / ${foreclosedCount}` }]
      : ["EMIs Paid / Due / Pending", { v: `${paid} / ${due} / ${pending}` }],
    ["Chassis No", { v: text(loan.CHASSISNO) }],
    ["Engine No", { v: text(loan.ENGINENO) }],
    ["Vehicle Category", { v: text(loan.vehicleCategory) }],
    ["Make", { v: text(loan.vehicleMake) }],
    ["Model", { v: text(loan.vehicleModel) }],
    ["Year of Make", { v: text(loan.yearOfMake) }],
    ["Bill Value", { v: num(loan.billValue), fmt: MONEY }],
    ["Purpose", { v: text(loan.purpose) }],
    ["RC/Vehicle No", { v: text(loan.rcNo) }],
    ["Bank Name", { v: text(loan.bankName) }],
    ["Account No", { v: text(loan.bankaccountnumber) }],
    ["IFSC Code", { v: text(loan.ifcecode) }],
    ["Account Type", { v: text(loan.accountype) }],
    ["Bank Branch", { v: text(loan.bankbranch) }],
    ["Aadhar No", { v: text(loan.addharNo) }],
    ["PAN No", { v: text(loan.panNo) }],
    ["Voter ID", { v: text(loan.voterId) }],
    ["Ration Card No", { v: text(loan.rationCardNo) }],
  ];
  if (loan.status === "foreclosed") {
    details.push(
      ["Foreclosure Date", { v: toExcelDate(loan.foreclosureDate), fmt: DATE }],
      ["Foreclosure Amount", { v: num(loan.foreclosureAmount), fmt: MONEY }],
      ["Foreclosure Charges", { v: num(loan.foreclosureCharges), fmt: MONEY }]
    );
  }
  fullWidthDetail(ws, "Address", text(loan.address));
  detailsBlock(ws, details);
  ws.addRow([]);

  // ---- Installment chart ----
  if (!amortOnly) {
  sectionRow(ws, "INSTALLMENT CHART");
  headerRow(ws, [
    "SNO",
    "Date",
    "Narration",
    "Stock(OS)",
    "Inst Due",
    "Recvd",
    "Status",
    "Balance",
    "Dr/Cr",
    "Remarks",
  ]);
  const { mergedList } = buildInstallmentLedger(loan, schedule, transactions);
  mergedList.forEach((row, idx) => {
    const balance = Number(row.balance ?? 0);
    const r = ws.addRow([
      idx + 1,
      toExcelDate(row.date),
      text(row.narration),
      num(row.stockOS),
      row.instDue ? Math.abs(row.instDue) : null,
      row.received ? Math.abs(row.received) : null,
      row.type === "installment" || row.type === "foreclosure" ? text(row.status) : "",
      Math.abs(balance),
      balance > 0 ? "Dr" : balance < 0 ? "Cr" : "",
      text(row.remarks),
    ]);
    const fill = solid(FILL[row.uiColor] ?? FILL.gray);
    r.eachCell({ includeEmpty: true }, (cell, col) => {
      if (col > LAST_COL) return;
      cell.fill = fill;
      cell.border = thin;
    });
    r.getCell(2).numFmt = DATE;
    [4, 5, 6, 8].forEach((c) => (r.getCell(c).numFmt = MONEY));
    r.getCell(1).alignment = { horizontal: "center" };
    r.getCell(7).alignment = { horizontal: "center" };
    r.getCell(9).alignment = { horizontal: "center" };
    r.getCell(10).alignment = { wrapText: true, vertical: "top" };
  });
  ws.addRow([]);
  ws.addRow([]);
  }

  // ---- Amort chart ----
  sectionRow(ws, "AMORT CHART");
  headerRow(ws, [
    "S.No",
    "Voucher ID",
    "Date",
    "EMI",
    "Interest",
    "Principal",
    "Outstanding",
    "Status",
  ]);
  if (schedule.length === 0) {
    const r = ws.addRow(["No amortization schedule for this case"]);
    ws.mergeCells(r.number, 1, r.number, 8);
    r.getCell(1).font = { italic: true, color: { argb: "FF6B7280" } };
  }
  schedule.forEach((s, idx) => {
    const r = ws.addRow([
      idx + 1,
      text(s.voucherId),
      toExcelDate(s.voucherDate),
      num(s.emi),
      num(s.interestAmt),
      num(s.principalReduction),
      num(s.principalDue),
      text(s.status),
    ]);
    r.eachCell({ includeEmpty: true }, (cell, col) => {
      if (col > 8) return;
      cell.border = thin;
    });
    r.getCell(1).alignment = { horizontal: "center" };
    r.getCell(3).numFmt = DATE;
    r.getCell(3).alignment = { horizontal: "left" };
    [4, 5, 6, 7].forEach((c) => (r.getCell(c).numFmt = MONEY));
    const statusCell = r.getCell(8);
    statusCell.alignment = { horizontal: "center" };
    if (s.status === "Paid") statusCell.fill = solid(FILL.green);
    else if (s.status === "Due") statusCell.fill = solid(FILL.red);
    else if (s.status === "Pending") statusCell.fill = solid(FILL.yellow);
    if (isInactive(s)) styleInactiveRow(r, 8);
  });
  if (schedule.length > 0 && !amortOnly) {
    const t = ws.addRow(["", "", "Total", totalEMI, totalInterest, totalPrincipal, null, ""]);
    for (let c = 1; c <= 8; c++) {
      const cell = t.getCell(c);
      cell.font = { bold: true };
      cell.fill = solid(FILL.header);
      cell.border = thin;
    }
    [4, 5, 6].forEach((c) => (t.getCell(c).numFmt = MONEY));
  }
};

// Compact layout for the single-case amort download: a short customer + loan
// summary, then the EMI schedule (no voucher id, no totals).
const A_COLS = 7;
const A_WIDTHS = [8, 16, 16, 16, 18, 16, 14];

const amortSectionRow = (ws: ExcelJS.Worksheet, title: string) => {
  const row = ws.addRow([title]);
  ws.mergeCells(row.number, 1, row.number, A_COLS);
  row.height = 20;
  const cell = row.getCell(1);
  cell.font = { bold: true, color: { argb: "FFFFFFFF" }, size: 11 };
  cell.fill = solid(FILL.section);
  cell.alignment = { vertical: "middle" };
};

// label A:B | value C:D | label E | value F:G
const amortPairRow = (
  ws: ExcelJS.Worksheet,
  left: [string, DetailValue],
  right?: [string, DetailValue]
) => {
  const row = ws.addRow([]);
  const r = row.number;
  const put = (
    lc: number,
    le: number,
    vc: number,
    ve: number,
    [label, value]: [string, DetailValue]
  ) => {
    if (le > lc) ws.mergeCells(r, lc, r, le);
    if (ve > vc) ws.mergeCells(r, vc, r, ve);
    const l = row.getCell(lc);
    l.value = label;
    l.font = { bold: true, color: { argb: "FF374151" } };
    l.fill = solid(FILL.label);
    l.border = thin;
    const v = row.getCell(vc);
    v.value = value.v === undefined || value.v === "" ? null : value.v;
    if (value.fmt) v.numFmt = value.fmt;
    v.alignment = { horizontal: "left", vertical: "top", wrapText: true };
    v.border = thin;
    const len = typeof value.v === "string" ? value.v.length : 0;
    const cap = ve > vc ? 40 : 22;
    if (len > cap) row.height = Math.max(row.height ?? 15, Math.ceil(len / cap) * 15 + 3);
    for (let c = lc; c <= ve; c++) row.getCell(c).border = thin;
  };
  put(1, 2, 3, 4, left);
  if (right) put(5, 5, 6, 7, right);
};

const writeAmortOnlySheet = (ws: ExcelJS.Worksheet, loan: any, schedule: any[]) => {
  A_WIDTHS.forEach((w, i) => (ws.getColumn(i + 1).width = w));
  ws.pageSetup = {
    orientation: "portrait",
    fitToPage: true,
    fitToWidth: 1,
    fitToHeight: 0,
    paperSize: 9,
  };

  const title = ws.addRow([`Amort Chart  —  ${text(loan.caseNo)}`]);
  ws.mergeCells(title.number, 1, title.number, A_COLS);
  title.height = 24;
  title.getCell(1).font = { bold: true, size: 14, color: { argb: "FFFFFFFF" } };
  title.getCell(1).fill = solid(FILL.title);
  title.getCell(1).alignment = { vertical: "middle" };
  ws.addRow([]);

  const contact = Array.isArray(loan.contactNo)
    ? loan.contactNo.filter((c: any) => c !== null && c !== undefined).join(", ")
    : text(loan.contactNo);
  // Last EMI actually demanded: a foreclosure's closed-out rows don't count.
  const activeRows = schedule.filter((s) => !isInactive(s));
  const lastEmi = activeRows.length ? activeRows[activeRows.length - 1].voucherDate : null;

  amortSectionRow(ws, "CUSTOMER DETAILS");
  amortPairRow(
    ws,
    ["Case No", { v: text(loan.caseNo) }],
    ["Status", { v: loan.status === "foreclosed" ? "Foreclosed" : "Active" }]
  );
  amortPairRow(
    ws,
    ["Customer Name", { v: text(loan.name) }],
    ["Contact", { v: contact }]
  );
  // Address: full width, wraps
  {
    const row = ws.addRow([]);
    const r = row.number;
    ws.mergeCells(r, 1, r, 2);
    ws.mergeCells(r, 3, r, A_COLS);
    const l = row.getCell(1);
    l.value = "Address";
    l.font = { bold: true, color: { argb: "FF374151" } };
    l.fill = solid(FILL.label);
    const v = row.getCell(3);
    v.value = text(loan.address) || null;
    v.alignment = { wrapText: true, vertical: "top", horizontal: "left" };
    for (let c = 1; c <= A_COLS; c++) row.getCell(c).border = thin;
    // ~75 chars fit per line across C:G; explicit newlines count too
    const lines = text(loan.address)
      .split(/\r?\n/)
      .reduce((n, ln) => n + Math.max(1, Math.ceil(ln.length / 75)), 0);
    row.height = Math.max(1, lines) * 15 + 3;
  }
  ws.addRow([]);

  amortSectionRow(ws, "LOAN DETAILS");
  amortPairRow(
    ws,
    ["Loan Amount", { v: num(loan.loanAmount), fmt: "#,##0" }],
    ["Tenure", { v: loan.tenure ? `${loan.tenure} months` : "" }]
  );
  amortPairRow(
    ws,
    ["Annual Interest", { v: loan.annualInterest != null ? `${loan.annualInterest}%` : "" }],
    ["Sanction Date", { v: toExcelDate(loan.startDate), fmt: DATE }]
  );
  amortPairRow(
    ws,
    ["EMI Start Date", { v: toExcelDate(loan.emiDate), fmt: DATE }],
    ["EMI Last Date", { v: toExcelDate(lastEmi), fmt: DATE }]
  );
  ws.addRow([]);

  amortSectionRow(ws, "AMORT CHART");
  headerRow(ws, ["S.No", "Date", "EMI", "Interest", "Principal", "Outstanding", "Status"]);
  if (schedule.length === 0) {
    const r = ws.addRow(["No amortization schedule for this case"]);
    ws.mergeCells(r.number, 1, r.number, A_COLS);
    r.getCell(1).font = { italic: true, color: { argb: "FF6B7280" } };
  }
  schedule.forEach((s, idx) => {
    const r = ws.addRow([
      idx + 1,
      toExcelDate(s.voucherDate),
      num(s.emi),
      num(s.interestAmt),
      num(s.principalReduction),
      num(s.principalDue),
      text(s.status),
    ]);
    for (let c = 1; c <= A_COLS; c++) r.getCell(c).border = thin;
    r.getCell(1).alignment = { horizontal: "center" };
    r.getCell(2).numFmt = DATE;
    r.getCell(2).alignment = { horizontal: "center" };
    [3, 4, 5, 6].forEach((c) => (r.getCell(c).numFmt = MONEY));
    const st = r.getCell(7);
    st.alignment = { horizontal: "center" };
    if (s.status === "Paid") st.fill = solid(FILL.green);
    else if (s.status === "Due") st.fill = solid(FILL.red);
    else if (s.status === "Pending") st.fill = solid(FILL.yellow);
    if (isInactive(s)) styleInactiveRow(r, A_COLS);
  });
};

const groupByCaseNo = <T extends { caseNo?: string }>(rows: T[]) => {
  const map = new Map<string, T[]>();
  for (const row of rows) {
    const key = row.caseNo ?? "";
    let list = map.get(key);
    if (!list) map.set(key, (list = []));
    list.push(row);
  }
  return map;
};

export const generateMasterExport = async (
  prefix: CasePrefix
): Promise<{ buffer: Buffer; caseCount: number }> => {
  const loans: any[] = await Loan.find({ caseNo: casePrefixQuery(prefix) }).lean();
  loans.sort((a, b) =>
    text(a.caseNo).localeCompare(text(b.caseNo), undefined, {
      numeric: true,
      sensitivity: "base",
    })
  );

  const caseNos = loans.map((l) => l.caseNo);
  const [schedules, transactions] = await Promise.all([
    LoanSchedule.find({ caseNo: { $in: caseNos } }).sort({ voucherDate: 1 }).lean(),
    Transaction.find({ caseNo: { $in: caseNos } }).sort({ date: 1 }).lean(),
  ]);
  const scheduleByCase = groupByCaseNo(schedules as any[]);
  const txnsByCase = groupByCaseNo(transactions as any[]);

  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Ganesh Motor LMS";
  workbook.created = new Date();

  const usedNames = new Set<string>();
  for (const loan of loans) {
    const ws = workbook.addWorksheet(sheetNameFor(loan.caseNo, usedNames));
    writeCaseSheet(
      ws,
      loan,
      scheduleByCase.get(loan.caseNo) ?? [],
      txnsByCase.get(loan.caseNo) ?? []
    );
  }

  const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
  return { buffer, caseCount: loans.length };
};


// One case, amort chart only: case details (no totals) + the EMI schedule.
export const generateCaseAmortExport = async (
  caseNo: string
): Promise<{ buffer: Buffer; loan: any } | null> => {
  const loan: any = await Loan.findOne({ caseNo }).lean();
  if (!loan) return null;
  const schedule = await LoanSchedule.find({ caseNo }).sort({ voucherDate: 1 }).lean();

  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Ganesh Motor LMS";
  workbook.created = new Date();
  const ws = workbook.addWorksheet("Amort Chart");
  writeAmortOnlySheet(ws, loan, schedule as any[]);

  const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
  return { buffer, loan };
};
