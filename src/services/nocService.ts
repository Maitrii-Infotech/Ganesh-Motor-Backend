import { Loan } from "../models/loanModel";
import { NocSetting } from "../models/NocSetting";
import { istDayStart, istYmd } from "../lib/dates";
import { ensureLoanStats } from "./loanStats";
import { logCaseActivity } from "./caseActivity";

/** A NOC is issued only once the loan is over: fully paid or foreclosed. */
export const isNocEligible = (loan: { status?: string; lifecycleStatus?: string | null }) =>
  loan.status === "foreclosed" || loan.lifecycleStatus === "CLOSED" || loan.lifecycleStatus === "FORECLOSED";

export type NocValues = Record<string, string | number | boolean>;

// Field kinds drive validation: text is trimmed and length-capped, "number"
// is a whole number in [min, max], "bool" is true/false.
type FieldSpec = { type: "text"; max?: number } | { type: "number"; min: number; max: number } | { type: "bool" };

const text = (max = 500): FieldSpec => ({ type: "text", max });

// The shipped wording, taken from the office's current NOC (MFGM00445 .doc).
// showDuplicate is no longer used: every download after a case's first always
// carries the duplicate mark. The key stays accepted so saved settings load.
export const NOC_DEFAULTS: NocValues = {
  companyName: "Mentor Finmart Pvt Ltd (MAITRII)",
  companyAddress: "11/70, Madyam Marg,,Mansarover,Jaipur,Rajasthan,302020",
  companyEmail: "mentor.finmart@gmail.com",
  showDuplicate: true,
  duplicateLabel: "Duplicate",
  title: "TERMINATION OF HPN",
  caseNoLabel: "CASE NO: -",
  toLine: "To,",
  authorityName: "The Registering Authority",
  authorityAddress: "",
  subject: "Termination of Hypothecation",
  salutation: "Dear Sir,",
  introText:
    "Please refer to the above subject. You are requested to terminate the hypothecation in favour of {company} having the following details:",
  enclosureText:
    "We enclose here with the form no 35 in duplicate duly signed by us for your necessary action and records.",
  validityDays: 90,
  validityNote: "NOTE: THIS NOC IS VALID TILL {validTill}",
  closingText: "Yours Faithfully,",
  // Sign-off: company line, room to sign, then the signatory title.
  signatoryText: "For {company}",
  signatoryTitle: "Authorised Signatory",
  form35Title: "FORM 35",
  form35Subtitle: "Notice for termination of agreement of Hire Purchase/ Lease/ Hypothecation",
  form35Body:
    "We hereby declare that the agreement of Hire Purchase/ lease/ hypothecation enter into between us has been terminated.\nWe therefore, requested that the note endorsed in the Certificate of Registration of Vehicle No. (Given hereunder) in respect of the said Agreement between us be cancelled.",
  form35SignatoryText: "For {company}",
  form35AuthorisedSign: "Authorized Sign",
  ownerSignLabel: "Signature of the registered owner",
  endorsementTitle: "OFFICE ENDORSEMENT",
  endorsementText:
    "Number ________ dated ________ office of the ________ the cancellation entry as requested above is recorded in this office record I Form 24 and registration certificate.",
  endorsementSign: "Sign of Registering Authority",
  postalLine: "To {company} , Jaipur,Jaipur,Jaipur,Maitrii,Pin Code : 302020",
};

const SPEC: Record<string, FieldSpec> = {
  companyName: text(150),
  companyAddress: text(300),
  companyEmail: text(150),
  showDuplicate: { type: "bool" },
  duplicateLabel: text(40),
  title: text(100),
  caseNoLabel: text(40),
  toLine: text(40),
  authorityName: text(150),
  authorityAddress: text(300),
  subject: text(200),
  salutation: text(60),
  introText: text(1000),
  enclosureText: text(1000),
  validityDays: { type: "number", min: 1, max: 3650 },
  validityNote: text(300),
  closingText: text(100),
  signatoryText: text(200),
  signatoryTitle: text(100),
  form35Title: text(100),
  form35Subtitle: text(300),
  form35Body: text(2000),
  form35SignatoryText: text(200),
  form35AuthorisedSign: text(100),
  ownerSignLabel: text(150),
  endorsementTitle: text(100),
  endorsementText: text(1000),
  endorsementSign: text(150),
  postalLine: text(300),
};

const SETTINGS_KEY = "noc";

/** Stored values laid over the shipped defaults, so a blank database still works. */
export const getNocSettings = async (): Promise<NocValues> => {
  const doc = await NocSetting.findOne({ key: SETTINGS_KEY }).lean();
  return { ...NOC_DEFAULTS, ...((doc?.values as NocValues) ?? {}) };
};

/** Checks an edit; returns the clean partial values or the first error. */
export const validateNocSettings = (input: any): { values?: NocValues; error?: string } => {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { error: "Settings must be an object." };
  const values: NocValues = {};
  for (const [key, raw] of Object.entries(input)) {
    const spec = SPEC[key];
    if (!spec) return { error: `Unknown setting "${key}".` };
    if (spec.type === "bool") {
      if (typeof raw !== "boolean") return { error: `"${key}" must be true or false.` };
      values[key] = raw;
    } else if (spec.type === "number") {
      const n = Number(raw);
      if (!Number.isInteger(n) || n < spec.min || n > spec.max) {
        return { error: `"${key}" must be a whole number from ${spec.min} to ${spec.max}.` };
      }
      values[key] = n;
    } else {
      if (typeof raw !== "string") return { error: `"${key}" must be text.` };
      const s = raw.replace(/\r\n/g, "\n").trim();
      if (s.length > (spec.max ?? 500)) return { error: `"${key}" is too long (max ${spec.max ?? 500}).` };
      values[key] = s;
    }
  }
  return { values };
};

export const saveNocSettings = async (values: NocValues, updatedBy?: string): Promise<NocValues> => {
  const current = await getNocSettings();
  const merged = { ...current, ...values };
  await NocSetting.findOneAndUpdate(
    { key: SETTINGS_KEY },
    { $set: { values: merged, updatedBy } },
    { upsert: true, new: true }
  );
  return merged;
};

export const resetNocSettings = async (): Promise<NocValues> => {
  await NocSetting.deleteOne({ key: SETTINGS_KEY });
  return { ...NOC_DEFAULTS };
};

const addDaysYmd = (ymd: string, days: number): string =>
  istYmd(new Date(istDayStart(ymd).getTime() + days * 24 * 60 * 60 * 1000));

const nocPayload = async (loan: any, duplicate: boolean) => {
  const settings = await getNocSettings();
  const issueDate = istYmd(new Date());
  return {
    settings,
    issueDate,
    validTill: addDaysYmd(issueDate, Number(settings.validityDays) || 90),
    // Which copy this is, as the user chose: duplicate copies carry the mark.
    duplicate,
    issueCount: loan.nocIssueCount ?? 0,
    // Set once the original was downloaded: only duplicates are left.
    originalIssuedAt: loan.nocOriginalIssuedAt ? istYmd(new Date(loan.nocOriginalIssuedAt)) : null,
    loan: {
      caseNo: loan.caseNo,
      name: loan.name ?? "",
      fatherName: loan.fatherName ?? "",
      regdNo: loan.rcNo ?? "",
      description: [loan.vehicleMake, loan.vehicleModel].filter(Boolean).join(" "),
      chassisNo: loan.CHASSISNO ?? "",
      engineNo: loan.ENGINENO ?? "",
      status: loan.status,
    },
  };
};

/**
 * The case's details for the letter, plus the current settings and dates,
 * for the preview of the chosen copy. Reading it issues nothing.
 */
export const buildNoc = async (caseNo: string, duplicate = false) => {
  await ensureLoanStats();
  const loan: any = await Loan.findOne({ caseNo }).lean();
  if (!loan) return null;
  if (!isNocEligible(loan)) return { notEligible: true as const };
  return nocPayload(loan, duplicate);
};

/**
 * Records one NOC download of the copy the user chose and returns the letter
 * for that copy. The original can be downloaded once per case: the update
 * that marks it only matches while no original is recorded, so of two
 * simultaneous attempts only one gets it. After that only duplicates.
 */
export const issueNoc = async (caseNo: string, duplicate: boolean) => {
  await ensureLoanStats();
  const current: any = await Loan.findOne({ caseNo }, { status: 1, lifecycleStatus: 1, nocOriginalIssuedAt: 1 }).lean();
  if (!current) return null;
  if (!isNocEligible(current)) return { notEligible: true as const };
  const now = new Date();
  const before: any = await Loan.findOneAndUpdate(
    duplicate ? { caseNo } : { caseNo, nocOriginalIssuedAt: null },
    {
      $inc: { nocIssueCount: 1 },
      $set: { nocLastIssuedAt: now, ...(duplicate ? {} : { nocOriginalIssuedAt: now }) },
      $min: { nocFirstIssuedAt: now },
    },
    { new: false }
  ).lean();
  if (!before) {
    const taken: any = await Loan.findOne({ caseNo }, { nocOriginalIssuedAt: 1 }).lean();
    return taken ? { originalTaken: true as const, originalIssuedAt: taken.nocOriginalIssuedAt as Date } : null;
  }
  if (!duplicate) before.nocOriginalIssuedAt = now;
  const copyNo = (before.nocIssueCount ?? 0) + 1;
  await logCaseActivity(
    caseNo,
    "noc_issued",
    `NOC downloaded — ${duplicate ? "duplicate" : "original"} copy (download #${copyNo})`
  );
  return nocPayload({ ...before, nocIssueCount: copyNo }, duplicate);
};
