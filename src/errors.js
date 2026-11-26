export class HttpError extends Error {
  constructor(status, code, message, detail) {
    super(message);
    this.status = status;
    this.code = code;
    this.detail = detail;
  }

  toJSON() {
    return {
      error: this.code,
      message: this.message,
      ...(this.detail ? { detail: this.detail } : {}),
    };
  }
}

export const badRequest = (message, detail) =>
  new HttpError(400, 'bad_request', message, detail);
export const unauthorized = (message = 'Authentication required') =>
  new HttpError(401, 'unauthorized', message);
export const forbidden = (message, detail) =>
  new HttpError(403, 'forbidden', message, detail);
export const notFound = (message = 'Not found') =>
  new HttpError(404, 'not_found', message);
export const conflict = (message, detail) =>
  new HttpError(409, 'conflict', message, detail);
export const tooLarge = (message, detail) =>
  new HttpError(413, 'payload_too_large', message, detail);
export const unprocessable = (message, detail) =>
  new HttpError(422, 'unprocessable', message, detail);
