import type { TestEnv } from './helpers.js';

/**
 * Worker steps the tests drive by hand. The server under test runs no background workers (FIELDLINE_RUN_WORKERS=false);
 * these call its test hooks (FIELDLINE_TEST_HOOKS=1, see internal/testhooks), which run the same step.
 */

export interface WorkerOptions {
  pollMs: number;
  batchSize: number;
  maxAttempts: number;
  /** Backoff for attempt n (1-based), in seconds. Over HTTP it is sent as its value for attempt 1 (tests use constants). */
  backoffSeconds: (attempt: number) => number;
  requestTimeoutMs: number;
}

/** The server's defaults: `backoffSeconds` here only marks "use the server's exponential backoff". */
export const defaultWorkerOptions: WorkerOptions = {
  pollMs: 500,
  batchSize: 100,
  maxAttempts: 12,
  backoffSeconds: (n) => Math.min(5 * 2 ** (n - 1), 3600),
  requestTimeoutMs: 10_000,
};

async function hook(env: TestEnv, path: string, body: Record<string, unknown>): Promise<number> {
  const res = await env.app.inject({ method: 'POST', url: path, payload: body });
  if (res.statusCode !== 200) throw new Error(`POST ${path} failed: ${res.statusCode} ${res.body}`);
  return res.json().count as number;
}

/** One outbox relay pass: events → webhook deliveries. Returns the number of events relayed. */
export function relayOnce(env: TestEnv, batchSize: number): Promise<number> {
  return hook(env, '/_test/relay', { batchSize });
}

/** One delivery pass. */
export function deliverOnce(env: TestEnv, opts: WorkerOptions): Promise<number> {
  const { backoffSeconds, pollMs: _pollMs, ...rest } = opts;
  return hook(env, '/_test/deliver', {
    ...rest,
    backoffSeconds: backoffSeconds === defaultWorkerOptions.backoffSeconds ? null : backoffSeconds(1),
  });
}

/** One SLA breach notification pass. Returns the number of breaches notified. */
export function notifyBreaches(env: TestEnv, limit?: number): Promise<number> {
  return hook(env, '/_test/sla/notify-breaches', limit === undefined ? {} : { limit });
}
