import { Schema, Document, model, Types } from "mongoose";

// One line of the activity timeline. Entries tied to a case carry its caseNo
// (the case page shows them); system-wide ones (NOC format changes, file
// uploads, logins) have none and appear only in the global activity log.
export interface ICaseActivity extends Document {
  caseNo?: string | null;
  type: string;
  message: string;
  /** Who did it: the logged-in user's email, absent for system jobs and old entries. */
  actorEmail?: string;
  actorId?: string;
  /** "user" for API requests, "system" for scheduled jobs. Absent on entries from before tracking. */
  source?: "user" | "system";
  /** Set once the case is deleted, so a new case reusing the number starts with a clean timeline. */
  deletedCaseId?: Types.ObjectId;
  createdAt: Date;
}

const caseActivitySchema = new Schema<ICaseActivity>(
  {
    caseNo: { type: String, default: null, index: true },
    type: { type: String, required: true },
    message: { type: String, required: true },
    actorEmail: { type: String },
    actorId: { type: String },
    source: { type: String, enum: ["user", "system"] },
    deletedCaseId: { type: Schema.Types.ObjectId, ref: "DeletedCase" },
  },
  { timestamps: true }
);

// Global activity log: newest first, optionally narrowed by type or user.
caseActivitySchema.index({ createdAt: -1 });
caseActivitySchema.index({ type: 1, createdAt: -1 });
caseActivitySchema.index({ actorEmail: 1, createdAt: -1 });

export default model<ICaseActivity>("CaseActivity", caseActivitySchema);
