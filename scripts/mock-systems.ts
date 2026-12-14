import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { sign, verify } from './lib/signing.js';

/**
 * Stand-ins for the external systems in the demo, on 127.0.0.1:57040:
 *  - POST /onecall  an 811 center: accepts locate requests, opens a ticket, then answers for each utility
 *  - POST /billing  a billing system: prints the completed work orders it would invoice
 *  - POST /alerts   an on-call pager: prints alerts from workflow notify actions
 * Both verify the JMS signature. Answers go back to the JMS inbound integration, signed with
 * the secrets `npm run demo` saved in .demo-integrations.json. Secrets are never printed.
 */
const PORT = Number(process.env.MOCK_PORT ?? 57040);
const JMS = process.env.JMS_URL ?? `http://127.0.0.1:${process.env.JMS_PORT ?? 57000}`;
const secrets = JSON.parse(await readFile(process.env.DEMO_INTEGRATIONS_FILE ?? '.demo-integrations.json', 'utf8')) as { inbound: Record<string, string>; outbound: Record<string, string> };
const later = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (...a: unknown[]) => console.log(new Date().toLocaleTimeString(), ...a);

async function toJms(integration: string, type: string, data: unknown) {
  const body = JSON.stringify({ type, timestamp: new Date().toISOString(), data });
  const id = `mock_${randomUUID()}`;
  const ts = Math.floor(Date.now() / 1000);
  const res = await fetch(`${JMS}/integrations/${integration}/inbound`, {
    method: 'POST', body,
    headers: { 'content-type': 'application/json', 'webhook-id': id, 'webhook-timestamp': String(ts), 'webhook-signature': sign(secrets.inbound[integration]!, id, ts, body) },
  });
  const out = (await res.json()) as { message?: { status: string; result: unknown }; detail?: string };
  log(`  → JMS ${type}: ${res.status} ${out.message ? `${out.message.status} ${JSON.stringify(out.message.result)}` : out.detail ?? ''}`);
}

let ticketSeq = 0;
async function locate(req: { callbackRef: string; address: { line1?: string } | null; excavationDate: string | null }) {
  const ticket = `${new Date().toISOString().slice(2, 7).replace('-', '')}-${String(++ticketSeq + 100).padStart(4, '0')}`;
  log(`811: locate requested for ${req.callbackRef} at ${req.address?.line1 ?? 'unknown address'} (dig ${req.excavationDate ?? 'date not given'}) → ticket ${ticket}`);
  await later(2000);
  await toJms('onecall', 'ticket.created', { ticketNumber: ticket, callbackRef: req.callbackRef, dueAt: new Date(Date.now() + 48 * 3_600_000).toISOString() });
  await later(4000);
  await toJms('onecall', 'ticket.responded', { ticketNumber: ticket, responses: [{ utility: 'Texas Gas', status: 'marked' }, { utility: 'Austin Energy', status: 'pending' }, { utility: 'AT&T', status: 'clear' }] });
  await later(4000);
  await toJms('onecall', 'ticket.responded', { ticketNumber: ticket, responses: [{ utility: 'Texas Gas', status: 'marked' }, { utility: 'Austin Energy', status: 'marked' }, { utility: 'AT&T', status: 'clear' }] });
}

const ROUTES: Record<string, { target: string; handle: (body: Record<string, unknown>) => void }> = {
  '/onecall': { target: 'onecall', handle: (b) => void locate(b as never).catch((e) => log('811 error', e.message)) },
  '/alerts': {
    target: 'oncall',
    handle: (b) => log(`pager: ${b.urgent ? 'URGENT ' : ''}${b.message}${b.link ? ` → ${b.link}` : ''}`),
  },
  '/billing': {
    target: 'billing',
    handle: (b) => {
      const lines = (b.lines as { code: string; quantity: number; unit: string; company: string | null }[]) ?? [];
      log(`billing: ${b.workOrder} (${b.jobType}) completed; ${lines.length ? lines.map((l) => `${l.quantity} ${l.unit} ${l.code} by ${l.company}`).join(', ') : 'no billable usage'}`
        + `${(b.unreviewedEntries as number) ? `; ${b.unreviewedEntries} entries still unreviewed` : ''}`);
    },
  },
};

createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const route = ROUTES[req.url ?? ''];
    if (!route || req.method !== 'POST') return res.writeHead(404).end();
    const secret = secrets.outbound[route.target];
    if (!secret || !verify(secret, req.headers as Record<string, string>, body)) {
      log(`${req.url}: rejected a request with a bad signature`);
      return res.writeHead(401).end();
    }
    res.writeHead(202).end();
    route.handle(JSON.parse(body));
  });
}).listen(PORT, '127.0.0.1', () => log(`mock 811 center, billing system and pager on http://127.0.0.1:${PORT}, answering ${JMS}`));
