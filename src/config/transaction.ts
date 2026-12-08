import { logger } from "../lib/logger";
import mongoose from "mongoose";
import { AsyncLocalStorage } from "async_hooks";

// Every Mongoose operation made inside connection.transaction() picks up the
// transaction's session automatically, so service code needs no `{ session }`
// plumbing.
mongoose.set("transactionAsyncLocalStorage", true);

const transactionScope = new AsyncLocalStorage<true>();
let supportCheck: Promise<boolean> | null = null;

// Multi-document transactions need a replica set or sharded cluster (Atlas
// always is). A plain local `mongod` is standalone: there we fall back to
// running without a transaction, which is acceptable for single-user dev only.
export const transactionsSupported = (): Promise<boolean> => {
  if (!supportCheck) {
    supportCheck = (async () => {
      const db = mongoose.connection.db;
      if (!db) throw new Error("MongoDB is not connected");
      const hello = await db.admin().command({ hello: 1 });
      const supported = Boolean(hello.setName) || hello.msg === "isdbgrid";
      if (!supported) {
        logger.warn(
          "[db] Standalone MongoDB detected: multi-document transactions are OFF. " +
            "Money operations are not atomic in this mode (use a replica set outside local dev)."
        );
      }
      return supported;
    })().catch((err) => {
      supportCheck = null;
      throw err;
    });
  }
  return supportCheck;
};

export const isInTransaction = (): boolean => transactionScope.getStore() === true;

/**
 * Runs `fn` as one all-or-nothing MongoDB transaction. Transient conflicts
 * (another request touched the same loan) make the driver re-run `fn` from
 * the start, so `fn` must load what it changes itself and have no side
 * effects outside the database. Nested calls join the outer transaction.
 */
export const runInTransaction = async <T>(fn: () => Promise<T>): Promise<T> => {
  if (isInTransaction()) return fn();
  if (!(await transactionsSupported())) return fn();
  return transactionScope.run(true, () => mongoose.connection.transaction(() => fn()));
};
