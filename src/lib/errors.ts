export class HttpError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown) { super(message); }
}
export const badRequest = (m: string, code = 'BAD_REQUEST', d?: unknown) => new HttpError(400, code, m, d);
export const unauthorized = (m = 'Authentication required', code = 'UNAUTHORIZED') => new HttpError(401, code, m);
export const forbidden = (m = 'You do not have permission to do this', code = 'FORBIDDEN') => new HttpError(403, code, m);
export const notFound = (m = 'Not found') => new HttpError(404, 'NOT_FOUND', m);
export const conflict = (m: string, code = 'CONFLICT') => new HttpError(409, code, m);
export const tooMany = (m = 'Too many requests, try again later') => new HttpError(429, 'RATE_LIMITED', m);
