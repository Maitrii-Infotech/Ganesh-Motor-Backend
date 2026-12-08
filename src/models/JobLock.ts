import { Schema, model } from "mongoose";
import { hostname } from "os";
import { randomUUID } from "crypto";

// Lease-style lock so a scheduled job runs on one process at a time, even
// with several backend instances (or the boot run, node-cron and
// /api/run-cron firing together). A crashed holder's lease simply expires.
interface IJobLock {
  _id: string;
  owner: string;
  lockedUntil: Date;
}

const jobLockSchema = new Schema<IJobLock>(
  {
    _id: { type: String },
    owner: { type: String, required: true },
    lockedUntil: { type: Date, required: true },
  },
  { versionKey: false }
);

const JobLock = model<IJobLock>("JobLock", jobLockSchema);

/** Returns an owner token if the lock was taken, or null if someone else holds it. */
export const acquireJobLock = async (name: string, ttlMs: number): Promise<string | null> => {
  const owner = `${hostname()}:${process.pid}:${randomUUID()}`;
  const now = new Date();
  try {
    const lock = await JobLock.findOneAndUpdate(
      { _id: name, lockedUntil: { $lte: now } },
      { $set: { owner, lockedUntil: new Date(now.getTime() + ttlMs) } },
      { upsert: true, new: true }
    ).lean();
    return lock?.owner === owner ? owner : null;
  } catch (err: any) {
    // Lock held: the filter didn't match, so the upsert tried to insert a
    // second document with the same _id.
    if (err?.code === 11000) return null;
    throw err;
  }
};

export const releaseJobLock = async (name: string, owner: string) => {
  await JobLock.updateOne({ _id: name, owner }, { $set: { lockedUntil: new Date(0) } });
};
