import { AsyncLocalStorage } from "async_hooks";
import { NextFunction, Request, Response } from "express";

// Who is making the current API request. Timeline entries written anywhere
// below a request handler pick this up (see services/caseActivity.ts), so
// service code needs no "user" argument. Outside a request (startup run,
// node-cron) there is no actor and entries are attributed to the system.
export interface Actor {
  userId?: string;
  email?: string;
}

interface RequestContext {
  actor?: Actor;
  ip?: string;
}

const storage = new AsyncLocalStorage<RequestContext>();

export const currentContext = (): RequestContext | undefined => storage.getStore();
export const currentActor = (): Actor | undefined => storage.getStore()?.actor;

const fromRequest = (req: Request): RequestContext => {
  const user = (req as any).user;
  return {
    actor: user ? { userId: user.userId ? String(user.userId) : undefined, email: user.email } : undefined,
    ip: req.ip,
  };
};

// Mount after requireAuth. Also mount again after multer: file uploads are
// parsed from stream events, which can drop the async context.
export const bindRequestContext = (req: Request, _res: Response, next: NextFunction) => {
  storage.run(fromRequest(req), () => next());
};

/** Runs fn with an explicit actor, e.g. on login before a token exists. */
export const runAsActor = <T>(actor: Actor, fn: () => T): T => storage.run({ actor }, fn);
