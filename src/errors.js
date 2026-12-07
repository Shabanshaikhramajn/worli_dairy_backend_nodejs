/** An error that maps directly to an HTTP response. `code` is a stable machine-readable string. */
export class HttpError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export const badRequest = (message, code = 'BAD_REQUEST', extra) => new HttpError(400, code, message, extra);
export const unauthorized = (message = 'Please sign in again.') => new HttpError(401, 'UNAUTHORIZED', message);
export const forbidden = (message = 'You are not allowed to do that.') => new HttpError(403, 'FORBIDDEN', message);
export const notFound = (message = 'Not found.') => new HttpError(404, 'NOT_FOUND', message);
export const conflict = (message, code = 'CONFLICT', extra) => new HttpError(409, code, message, extra);
