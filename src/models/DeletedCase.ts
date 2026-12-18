import { Schema, Document, model, Types } from "mongoose";

// Full copy of a case taken just before it is deleted: the loan, its EMI
// schedule, transactions and remarks, exactly as stored. Nothing reads this
// in normal use; it exists so a case deleted by mistake can be restored
// by hand and so the deletion can be audited.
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
  createdAt: Date;
}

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
  },
  { timestamps: true, minimize: false }
);

export const DeletedCase = model<IDeletedCase>("DeletedCase", deletedCaseSchema);
