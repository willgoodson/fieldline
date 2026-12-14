import { api } from '@/shared/api';

/** Sends a test event to a subscription and returns a short line describing what the receiver did. */
export async function sendTest(id: string): Promise<{ ok: boolean; text: string }> {
  const r = (await api.post('/webhooks/{id}/test', { path: { id } })).data;
  const took = `${r.latencyMs} ms`;
  if (r.ok) return { ok: true, text: `Test delivered: HTTP ${r.status} in ${took}.` };
  return { ok: false, text: r.status !== null ? `Test failed: the receiver answered HTTP ${r.status} after ${took}.` : `Test failed after ${took}: ${r.error}.` };
}
