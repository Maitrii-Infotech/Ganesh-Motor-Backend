// Response shapes for /api/v1. The stored documents keep their legacy field
// names (CHASSISNO, ifcecode, addharNo, VocharId, ...) so the old /api routes
// and existing data keep working; v1 clients only ever see the names below.

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const str = (v: unknown) => (v == null || v === "" ? null : String(v));

export const toLoanSummaryDto = (l: any) => ({
  caseNo: l.caseNo,
  name: l.name,
  contactNo: l.contactNo ?? [],
  loanAmount: num(l.loanAmount),
  tenure: num(l.tenure),
  annualInterest: num(l.annualInterest),
  startDate: l.startDate ?? null,
  emiDate: l.emiDate ?? null,
  umrn: str(l.umrnNo),
  status: l.status ?? "active",
  lifecycleStatus: l.lifecycleStatus ?? null,
  principalOutstanding: num(l.principalOutstands),
  futureUnearnedInterest: num(l.futureUnearnedInterest),
  ledgerBalance: num(l.ledgerBalance),
  emiAmount: num(l.emiAmount),
  dueCount: num(l.dueCount),
  dueAmount: num(l.dueAmount),
  paidCount: num(l.paidCount),
  excessAmount: Math.max(0, num(l.ledgerBalance) - num(l.dueAmount)),
  nextDueDate: l.nextDueDate ?? null,
});

export const toLoanDetailDto = (l: any) => ({
  ...toLoanSummaryDto(l),
  address: l.address ?? null,
  vehicle: {
    chassisNo: str(l.CHASSISNO),
    engineNo: str(l.ENGINENO),
    category: str(l.vehicleCategory),
    make: str(l.vehicleMake),
    model: str(l.vehicleModel),
    yearOfMake: l.yearOfMake ?? null,
    billValue: l.billValue ?? null,
    rcNo: str(l.rcNo),
    purpose: str(l.purpose),
  },
  bank: {
    bankName: str(l.bankName),
    bankAccountNo: str(l.bankaccountnumber),
    ifscCode: str(l.ifcecode),
    accountType: str(l.accountype),
    bankBranch: str(l.bankbranch),
  },
  kyc: {
    aadhaarNo: str(l.addharNo),
    panNo: str(l.panNo),
    voterId: str(l.voterId),
    rationCardNo: str(l.rationCardNo),
  },
  foreclosure:
    l.status === "foreclosed"
      ? {
          date: l.foreclosureDate ?? null,
          amount: num(l.foreclosureAmount),
          charges: num(l.foreclosureCharges),
          transactionId: l.foreclosureTransactionId ? String(l.foreclosureTransactionId) : null,
        }
      : null,
});

export const toInstallmentDto = (s: any) => ({
  id: String(s._id),
  voucherId: str(s.voucherId),
  voucherDate: s.voucherDate ?? null,
  emi: num(s.emi),
  interestAmount: num(s.interestAmt),
  principalReduction: num(s.principalReduction),
  principalDue: num(s.principalDue),
  futureUnearnedInterest: num(s.futureUnearnedInterestLoanSchedule),
  paidAmount: num(s.paidAmount),
  status: s.status ?? null,
});

export const toTransactionDto = (t: any) => ({
  id: String(t._id),
  caseNo: t.caseNo ?? null,
  date: t.date ?? null,
  // NACH rows store the bank file's "Amount"; manual rows store "amount".
  amount: num(t.amount ?? t.Amount),
  otherCharges: num(t.otherCharges),
  paymentMode: t.paymentMode ?? null,
  status: str(t.Status),
  remarks: str(t.remarks),
  narration: str(t.narration),
  umrn: str(t.UMRN),
  beneficiaryName: str(t.Beneficiary_Account_Holder_Name),
  reference: str(t.Transaction_Reference),
  voucherId: str(t.VocharId),
  voucherDate: t.VocharDate ?? null,
  valueDate: str(t.Value_Date),
  transferType: t.transferType ?? null,
  linkedCaseNo: str(t.linkedCaseNo),
  linkedTransactionId: t.linkedTransactionId ? String(t.linkedTransactionId) : null,
});
