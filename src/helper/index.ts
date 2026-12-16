import { Response } from "express";

export const STATUS_CODES = {
  OK: 200,
  CREATED: 201,
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  INTERNAL_SERVER_ERROR: 500,
} as const;

type StatusCode = (typeof STATUS_CODES)[keyof typeof STATUS_CODES];

export function sendSuccessResponse(
  res: Response,
  data: any,
  message: string = "Success",
  statusCode: StatusCode = STATUS_CODES.OK
): void {
  res.status(statusCode).json({
    success: true,
    message,
    data,
  });
}

export function sendErrorResponse(
  res: Response,
  error: Error | { message: string },
  statusCode: StatusCode = STATUS_CODES.INTERNAL_SERVER_ERROR
): void {
  res.status(statusCode).json({
    success: false,
    message: error.message || "An error occurred",
  });
}

// Parses "DD/MM/YYYY" (or DD-MM-YY) text — the format NACH return files use
// for Value_Date — into a local-time Date. A Date passes through unchanged.
export function parseDDMMYYYY(value: unknown): Date | undefined {
  if (value instanceof Date) {
    return isNaN(value.getTime()) ? undefined : value;
  }
  const str = String(value ?? "").trim();
  const match = str.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2}|\d{4})$/);
  if (!match) return undefined;
  const [, day, month, rawYear] = match;
  const year =
    rawYear.length === 2 ? 2000 + Number(rawYear) : Number(rawYear);
  const date = new Date(year, Number(month) - 1, Number(day));
  // new Date() silently rolls an out-of-range month/day into later months/
  // years instead of failing (e.g. month 30 becomes +2 years, month 6) —
  // reject that instead of returning a nonsense date.
  if (date.getMonth() !== Number(month) - 1) return undefined;
  return isNaN(date.getTime()) ? undefined : date;
}

// export const statusCode = {
//   ok: 200,
//   created: 201,
//   accepted: 202,
//   no_content: 204,
//   bad_request: 400,
//   unauthorized: 401,
//   forbidden: 403,
//   not_found: 404,
//   method_not_allowed: 405,
//   conflict: 409,
//   unprocessable_entity: 422,
//   internal_server_error: 500,
//   not_implemented: 501,
//   bad_gateway: 502,
//   service_unavailable: 503,
//   gateway_timeout: 504,
// };
// export default statusCode;

// import {Response} from 'express';
// export default function response(
//   res: Response,
//   status: number,
//   data: unknown,
//   message: string,
// ) {
//   return res.status(status).json({
//     message,
//     data,
//   });
// }
