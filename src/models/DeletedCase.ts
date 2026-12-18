import { Schema, Document, model, Types } from "mongoose";

// Full copy of a case taken just before it is deleted: the loan, its EMI
// schedule, transactions and remarks, exactly as stored. The Deleted cases
// page lists these and can put a case back (services/caseDeletion.ts).
export interface IDeletedCase extends Document<Types.ObjectId> {
  caseNo: string;
  name?: string;
  reason: string;
  deletedByEmail?: string;
  deletedById?: string;
  loan: Record<string, unknown>;
  schedules: Record<string, unknown>[];
  transactions: Record<string, unknown>[];
  remarks: Record<string, unknown>[];
  /** Set once the case has been put back; an archive restores only once. */
  restoredAt?: Date;
  restoredByEmail?: string;
  createdAt: Date;
}

// (restoredAt marks it used, it is never removed, so the audit trail stays.)
const deletedCaseSchema = new Schema<IDeletedCase>(
  {
    caseNo: { type: String, required: true, index: true },
    name: { type: String },
    reason: { type: String, required: true },
    deletedByEmail: { type: String },
    deletedById: { type: String },
    loan: { type: Schema.Types.Mixed, required: true },
    schedules: { type: Schema.Types.Mixed, default: [] },
    transactions: { type: Schema.Types.Mixed, default: [] },
    remarks: { type: Schema.Types.Mixed, default: [] },
    restoredAt: { type: Date },
    restoredByEmail: { type: String },
  },
  { timestamps: true, minimize: false }
);

deletedCaseSchema.index({ createdAt: -1 });

export const DeletedCase = model<IDeletedCase>("DeletedCase", deletedCaseSchema);
