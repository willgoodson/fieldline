/** Error rendered as RFC 9457 `application/problem+json`. */
export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export const badRequest = (code: string, msg: string, details?: Record<string, unknown>) => new ApiError(400, code, msg, details);
export const unauthorized = (msg = 'Authentication required') => new ApiError(401, 'unauthorized', msg);
export const forbidden = (msg = 'Not allowed') => new ApiError(403, 'forbidden', msg);
export const notFound = (what: string) => new ApiError(404, 'not_found', `${what} not found`);
export const conflict = (code: string, msg: string, details?: Record<string, unknown>) => new ApiError(409, code, msg, details);
export const preconditionFailed = (msg: string, details?: Record<string, unknown>) => new ApiError(412, 'version_mismatch', msg, details);
export const preconditionRequired = (msg: string) => new ApiError(428, 'precondition_required', msg);
export const unprocessable = (code: string, msg: string, details?: Record<string, unknown>) => new ApiError(422, code, msg, details);
