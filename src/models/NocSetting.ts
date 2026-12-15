import mongoose, { Document, Schema } from "mongoose";

// One document (key "noc") holds the wording of the NOC letter and Form 35.
// Text fields may use {company}, {caseNo}, {date} and {validTill} placeholders;
// the frontend fills them in when it draws the letter.
export interface INocSetting extends Document {
  key: string;
  values: Record<string, string | number | boolean>;
  updatedBy?: string;
}

const nocSettingSchema = new Schema(
  {
    key: { type: String, required: true, unique: true },
    values: { type: Schema.Types.Mixed, default: {} },
    updatedBy: { type: String },
  },
  { timestamps: true, minimize: false }
);

export const NocSetting = mongoose.model<INocSetting>("NocSetting", nocSettingSchema);
