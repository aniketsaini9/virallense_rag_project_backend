/** An error that is safe to show to the client: it carries its own HTTP status. */
export class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export const badRequest = (message: string, code = "bad_request") => new HttpError(400, code, message);
export const unauthorized = (message = "Please sign in.") => new HttpError(401, "unauthorized", message);
export const forbidden = (message: string, code = "forbidden") => new HttpError(403, code, message);
/**
 * Used for both "does not exist" and "belongs to someone else", so the API never
 * reveals whether another user's document id is real.
 */
export const notFound = (what = "Not found") => new HttpError(404, "not_found", what);
export const conflict = (message: string, code = "conflict") => new HttpError(409, code, message);
