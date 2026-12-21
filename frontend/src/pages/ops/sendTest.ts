import { api } from '@/shared/api';

/** Sends a test event to a subscription and returns a short line describing what the receiver did, and what was sent. */
export async function sendTest(id: string, url = ''): Promise<{ ok: boolean; text: string; payload: string }> {
  const r = (await api.post('/webhooks/{id}/test', { path: { id } })).data;
  const took = `${r.latencyMs} ms`;
  const payload = r.payload ?? '';
  if (url.startsWith('mailto:')) {
    return r.ok ? { ok: true, payload, text: `Test email sent in ${took}.` } : { ok: false, payload, text: `Test email not sent: ${r.error}.` };
  }
  if (r.ok) return { ok: true, payload, text: `Test delivered: HTTP ${r.status} in ${took}.` };
  if (r.status !== null) return { ok: false, payload, text: `Test failed after ${took}: the receiver answered ${r.error ?? `HTTP ${r.status}`}` };
  return { ok: false, payload, text: `Test failed after ${took}. ${r.error ?? 'The receiver could not be reached.'}` };
}
