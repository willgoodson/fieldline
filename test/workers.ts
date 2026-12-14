import * as ts from '../src/webhooks/workers.js';
import { notifyBreaches as tsNotifyBreaches } from '../src/sla/clock.js';
import { IS_GO, type TestEnv } from './helpers.js';

/**
 * Worker steps the tests drive by hand. Against the TypeScript server they call the functions directly; in parity
 * mode (TEST_TARGET=go) they call the Go server's test hooks (JMS_TEST_HOOKS=1), which run the same step there.
 */

async function hook(env: TestEnv, path: string, body: Record<string, unknown>): Promise<number> {
  const res = await env.app.inject({ method: 'POST', url: path, payload: body });
  if (res.statusCode !== 200) throw new Error(`POST ${path} failed: ${res.statusCode} ${res.body}`);
  return res.json().count as number;
}

/** One outbox relay pass: events → webhook deliveries. Returns the number of events relayed. */
export function relayOnce(env: TestEnv, batchSize: number): Promise<number> {
  return IS_GO ? hook(env, '/_test/relay', { batchSize }) : ts.relayOnce(env.db, batchSize);
}

/**
 * One delivery pass. Over HTTP the backoff function cannot travel, so it is sent as its value for attempt 1
 * (the tests use constant backoffs), or null for the default exponential backoff.
 */
export function deliverOnce(env: TestEnv, opts: ts.WorkerOptions): Promise<number> {
  if (!IS_GO) return ts.deliverOnce(env.db, opts);
  const { backoffSeconds, pollMs: _pollMs, ...rest } = opts;
  return hook(env, '/_test/deliver', {
    ...rest,
    backoffSeconds: backoffSeconds === ts.defaultWorkerOptions.backoffSeconds ? null : backoffSeconds(1),
  });
}

/** One SLA breach notification pass. Returns the number of breaches notified. */
export function notifyBreaches(env: TestEnv, limit?: number): Promise<number> {
  return IS_GO ? hook(env, '/_test/sla/notify-breaches', limit === undefined ? {} : { limit }) : tsNotifyBreaches(env.db, limit);
}
