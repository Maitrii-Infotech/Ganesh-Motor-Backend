import mongoose, { Document, Schema } from "mongoose";

export interface ILoan extends Document {
  caseNo: string;
  name: string;
  fatherName?: string;
  address: string;
  contactNo: number[];
  loanAmount: number;
  tenure: number;
  annualInterest: number;
  startDate: Date;
  emiDate: Date;
  loanScheduleIds?: string[];
  umrnNo: string;
  principalOutstands: number;
  futureUnearnedInterest: number;
  ledgerBalance?: number;
  CHASSISNO: string;
  ENGINENO: string;
  bankName: String;
  bankaccountnumber: String;
  ifcecode: String;
  accountype: String;
  bankbranch: String;
  addharNo:string;
  panNo:string;
  voterId?: string;
  rationCardNo?: string;
  vehicleCategory?: string;
  vehicleMake?: string;
  vehicleModel?: string;
  yearOfMake?: number;
  billValue?: number;
  purpose?: string;
  rcNo?: string;
  transactions?: mongoose.Types.ObjectId[];
  status: "active" | "foreclosed";
  foreclosureDate?: Date;
  foreclosureAmount?: number;
  foreclosureCharges?: number;
  // NOC downloads: the first is the original, every later one a duplicate.
  nocIssueCount?: number;
  nocFirstIssuedAt?: Date;
  nocLastIssuedAt?: Date;
  /** When the original NOC was downloaded; later downloads must be duplicates. */
  nocOriginalIssuedAt?: Date;
  foreclosureTransactionId?: mongoose.Types.ObjectId;
  preForeclosurePrincipalOutstands?: number;
  preForeclosureFutureUnearnedInterest?: number;
  // Stored stats, maintained by services/loanStats.ts
  lifecycleStatus?: "ACTIVE" | "MATURED_OVERDUE" | "CLOSED" | "FORECLOSED" | null;
  emiAmount?: number;
  dueCount?: number;
  dueAmount?: number;
  paidCount?: number;
  nextDueDate?: Date | null;
  statsUpdatedAt?: Date;
}

const loanSchema: Schema = new Schema({
  caseNo: { type: String, required: true, unique: true },
  name: { type: String, required: true },
  // Father/husband name for the "S/O" line on the NOC; optional.
  fatherName: { type: String },
  address: { type: String, required: true },
  contactNo: [{ type: Number, required: true }],
  loanAmount: { type: Number, required: true },
  tenure: { type: Number, required: true },
  annualInterest: { type: Number, required: true },
  startDate: { type: Date, required: true },
  emiDate: { type: Date, required: true },
  umrnNo: { type: String },
  principalOutstands: { type: Number },
  futureUnearnedInterest: { type: Number },
  ledgerBalance: { type: Number, default: 0 },
  CHASSISNO: { type: String },
  ENGINENO: { type: String },
  bankName: { type: String },
  bankaccountnumber: { type: String },
  ifcecode: { type: String },
  accountype: { type: String },
  bankbranch: { type: String },
  addharNo: { type: String },
  panNo: { type: String },
  voterId: { type: String },
  rationCardNo: { type: String },
  // Vehicle details, all optional. Category is free text rather than an enum
  // so a bulk-upload typo can't block a whole case from saving; the form and
  // edit dialog offer the fixed list.
  vehicleCategory: { type: String },
  vehicleMake: { type: String },
  vehicleModel: { type: String },
  yearOfMake: { type: Number },
  billValue: { type: Number },
  purpose: { type: String },
  rcNo: { type: String },
  status: { type: String, enum: ["active", "foreclosed"], default: "active" },
  foreclosureDate: { type: Date },
  foreclosureAmount: { type: Number },
  foreclosureCharges: { type: Number, default: 0 },
  nocIssueCount: { type: Number, default: 0 },
  nocFirstIssuedAt: { type: Date },
  nocLastIssuedAt: { type: Date },
  nocOriginalIssuedAt: { type: Date },
  foreclosureTransactionId: { type: mongoose.Schema.Types.ObjectId, ref: "Transaction" },
  preForeclosurePrincipalOutstands: { type: Number },
  preForeclosureFutureUnearnedInterest: { type: Number },

  // Derived from the installments; see services/loanStats.ts.
  lifecycleStatus: {
    type: String,
    enum: ["ACTIVE", "MATURED_OVERDUE", "CLOSED", "FORECLOSED", null],
    default: null,
  },
  emiAmount: { type: Number },
  dueCount: { type: Number },
  dueAmount: { type: Number },
  paidCount: { type: Number },
  nextDueDate: { type: Date },
  statsUpdatedAt: { type: Date },

  loanScheduleIds: [
    { type: mongoose.Schema.Types.ObjectId, ref: "LoanSchedule" },
  ],

   transactions: [
    { type: mongoose.Schema.Types.ObjectId, ref: "Transaction" }
  ],
});

loanSchema.index({ status: 1 });
loanSchema.index({ lifecycleStatus: 1, caseNo: 1 });

export const Loan = mongoose.model<ILoan>("Loan", loanSchema);
