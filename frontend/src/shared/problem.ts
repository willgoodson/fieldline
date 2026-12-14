// problem+json errors from the API, shown as one readable line.

/** The API's error body (RFC 9457 problem details, plus the `details` the server adds). */
export interface Problem {
  type?: string;
  title?: string;
  status?: number;
  code?: string;
  detail?: string;
  details?: {
    failures?: { guard?: string; message: string }[];
    problems?: (string | { path: string; message: string })[];
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

/** A non-2xx answer. `status` is undefined for errors that never reached the server (no signal). */
export class ApiError extends Error {
  readonly status: number | undefined;
  readonly body: Problem | null;

  constructor(status: number | undefined, body: Problem | null, message?: string) {
    super(message ?? body?.title ?? (status === undefined ? 'Could not reach the server.' : `HTTP ${status}`));
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
  }

  /** The problem `code` (for example `edit_window_closed`), if the server sent one. */
  get code(): string | undefined {
    return this.body?.code;
  }
}

/** Problem details as one readable line, including why a guarded transition is blocked. */
export function describeError(err: unknown): string {
  if (!(err instanceof ApiError)) return err instanceof Error ? err.message : String(err);
  const failures = err.body?.details?.failures;
  if (failures?.length) return `${err.message}: ${failures.map((f) => f.message).join('; ')}`;
  const problems = err.body?.details?.problems;
  if (problems?.length) return `${err.message}: ${problems.map((p) => (typeof p === 'string' ? p : `${p.path} ${p.message}`)).join('; ')}`;
  return err.body?.detail ? `${err.message}: ${err.body.detail}` : err.message;
}

/** Like describeError, but for forms where "no signal" deserves its own words. */
export function problemText(err: unknown, fallback: string): string {
  if (err instanceof ApiError) {
    if (err.status === undefined) return `${fallback} Check your signal and try again.`;
    return err.body?.detail || err.body?.title || err.message || fallback;
  }
  return err instanceof Error && err.message ? err.message : fallback;
}
