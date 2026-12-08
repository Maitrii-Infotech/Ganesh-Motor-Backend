import mongoose from "mongoose";

const loanScheduleSchema = new mongoose.Schema({
  caseNo: String,
  voucherId: String,
  voucherDate: Date,
  emi: Number,
  interestAmt: Number,
  principalReduction: Number,
  principalDue: Number,
  status: String, 
  futureUnearnedInterestLoanSchedule:Number,
  paidAmount: { type: Number, default: 0 },
});

// Per-case reads (schedule, sweeps, rollbacks) and the daily job's
// status+date scan were full collection scans without these.
loanScheduleSchema.index({ caseNo: 1, voucherDate: 1 });
loanScheduleSchema.index({ status: 1, voucherDate: 1 });

export const LoanSchedule = mongoose.model("LoanSchedule", loanScheduleSchema);
