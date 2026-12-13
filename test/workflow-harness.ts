/**
 * Generic helpers for the all-workflows suite (workflows-all.test.ts).
 *
 * Nothing here knows the seeded workflows. Everything is built from the published
 * definitions: guard satisfaction (`satisfy`), guard violation (`violate`), a path
 * finder that walks a job to any stage, and value generators driven by JSON Schema.
 */
import { GuardDef, ActionDef, ROLES, isTerminal, transitionsFrom, type TransitionDef, type WorkflowDefinition } from '../src/workflow/definition.js';
import { caller, makeCrew, orgId, point, slot, upload, type Caller, type TestEnv } from './helpers.js';

// ---------------------------------------------------------------------------
// Basics
// ---------------------------------------------------------------------------

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export interface H {
  env: TestEnv;
  admin: Caller;
  /** One caller per role, with every scope and no department/org limits (contractor belongs to the internal org). */
  roles: Record<string, Caller>;
  utilityOrgId: string;
  crewId: string;
  /** A technician who is a member of `crewId`: receives crew notifications. */
  crewTech: Caller;
  usageCodes: { code: string; kind: string; active: boolean }[];
  templates: Map<string, Json>;
  defs: Map<string, WorkflowDefinition>;
  seq: number;
  /** Open jobs created, by id: lets tests label failures. */
  names: Map<string, string>;
  leafType?: string;
}

/** A job type whose workflow has no childrenComplete guard: safe to create as a child without recursing forever. */
async function leafJobType(h: H): Promise<string> {
  if (!h.leafType) {
    const wfs = await loadPublishedWorkflows(h.admin);
    const leaf = wfs.find((w) => w.jobTypes.length && !w.definition.transitions.some((t) => (t.guards ?? []).some((g) => g.type === 'childrenComplete')));
    if (!leaf) throw new Error('no job type without childrenComplete to use as a child');
    h.leafType = leaf.jobTypes[0]!.key;
  }
  return h.leafType;
}

export const GUARD_TYPES: string[] = ((GuardDef as Json).anyOf as Json[]).map((s) => s.properties.type.const as string);
export const ACTION_TYPES: string[] = ((ActionDef as Json).anyOf as Json[]).map((s) => s.properties.type.const as string);

export async function makeHarness(env: TestEnv): Promise<H> {
  const admin = await caller(env, 'admin');
  const utilityOrgId = (await admin.req('GET', '/orgs')).json().items.find((o: { key: string }) => o.key === 'utility').id as string;
  const roles: Record<string, Caller> = {};
  for (const role of ROLES) {
    roles[role] = role === 'admin' ? admin : await caller(env, role, { orgId: role === 'contractor' ? utilityOrgId : undefined, name: `wf-${role}` });
  }
  const crewTech = await caller(env, 'technician', { name: 'wf-crew-tech' });
  const crewId = await makeCrew(env, admin, 'wf-internal-crew', utilityOrgId, [crewTech.clientId], 'field_ops');
  const usageCodes = (await admin.req('GET', '/usage-codes')).json().items;
  const templates = new Map<string, Json>();
  for (const t of (await admin.req('GET', '/form-templates')).json().items) templates.set(t.key, t);
  return { env, admin, roles, utilityOrgId, crewId, crewTech, usageCodes, templates, defs: new Map(), seq: 0, names: new Map() };
}

export async function ok(res: { statusCode: number; body: string; json: () => Json }, ...statuses: number[]): Promise<Json> {
  const want = statuses.length ? statuses : [200, 201, 204];
  if (!want.includes(res.statusCode)) throw new Error(`expected ${want.join('/')} but got ${res.statusCode}: ${res.body.slice(0, 600)}`);
  return res.body ? res.json() : null;
}

export const today = (daysAgo = 1) => new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10);

// ---------------------------------------------------------------------------
// Published workflows
// ---------------------------------------------------------------------------

export interface PublishedWorkflow {
  key: string;
  name: string;
  version: number;
  definition: WorkflowDefinition;
  jobTypes: { key: string; name: string; customFieldSchema: Json }[];
}

/** Every published workflow (latest published version) with the active job types that use it. */
export async function loadPublishedWorkflows(admin: Caller): Promise<PublishedWorkflow[]> {
  const list = (await admin.req('GET', '/workflows')).json().items as { key: string; name: string; versions: { version: number; status: string }[] }[];
  const jobTypes = (await admin.req('GET', '/job-types')).json().items as Json[];
  const out: PublishedWorkflow[] = [];
  for (const w of list) {
    const published = w.versions.filter((v) => v.status === 'published').map((v) => v.version);
    if (!published.length) continue;
    const version = Math.max(...published);
    const full = (await admin.req('GET', `/workflows/${w.key}/versions/${version}`)).json();
    out.push({
      key: w.key, name: w.name, version, definition: full.definition,
      jobTypes: jobTypes.filter((t) => t.workflowKey === w.key && t.active).map((t) => ({ key: t.key, name: t.name, customFieldSchema: t.customFieldSchema })),
    });
  }
  return out;
}

/** The (stage, transition) pairs a workflow offers: `*` expands to every non-terminal stage. */
export function transitionPairs(def: WorkflowDefinition): { from: string; t: TransitionDef }[] {
  const pairs: { from: string; t: TransitionDef }[] = [];
  for (const s of def.stages) {
    if (isTerminal(s.category)) {
      for (const t of def.transitions) if (t.from.includes(s.key)) pairs.push({ from: s.key, t }); // explicit from a terminal stage
      continue;
    }
    for (const t of transitionsFrom(def, s.key)) pairs.push({ from: s.key, t });
  }
  return pairs;
}

export async function defOf(h: H, wf: { key: string; version: number }): Promise<WorkflowDefinition> {
  const id = `${wf.key}@${wf.version}`;
  if (!h.defs.has(id)) h.defs.set(id, (await h.admin.req('GET', `/workflows/${wf.key}/versions/${wf.version}`)).json().definition);
  return h.defs.get(id)!;
}

/** Shortest list of transitions from one stage to another, never passing through a cancelled stage. */
export function pathTo(def: WorkflowDefinition, from: string, to: string): TransitionDef[] | null {
  const cat = new Map(def.stages.map((s) => [s.key, s.category]));
  const prev = new Map<string, { stage: string; t: TransitionDef }>();
  const seen = new Set([from]);
  const queue = [from];
  while (queue.length) {
    const s = queue.shift()!;
    if (s === to) break;
    if (isTerminal(cat.get(s)!)) continue;
    for (const t of transitionsFrom(def, s)) {
      if (seen.has(t.to) || (cat.get(t.to) === 'cancelled' && t.to !== to)) continue;
      seen.add(t.to);
      prev.set(t.to, { stage: s, t });
      queue.push(t.to);
    }
  }
  if (!seen.has(to)) return null;
  const path: TransitionDef[] = [];
  for (let at = to; at !== from;) {
    const p = prev.get(at)!;
    path.unshift(p.t);
    at = p.stage;
  }
  return path;
}

// ---------------------------------------------------------------------------
// JSON Schema -> valid values
// ---------------------------------------------------------------------------

/** A value that satisfies the schema (enough of JSON Schema for the job fields and form templates here). */
export function valueFor(s: Json, name = 'value'): unknown {
  if (!s || typeof s !== 'object') return 'test';
  if (s.const !== undefined) return s.const;
  if (Array.isArray(s.enum)) return s.enum[0];
  if (s.anyOf?.length) return valueFor(s.anyOf[0], name);
  const type = Array.isArray(s.type) ? s.type.find((t: string) => t !== 'null') : s.type;
  const lo = s.minimum ?? (s.exclusiveMinimum !== undefined ? s.exclusiveMinimum + 1 : undefined);
  const hi = s.maximum ?? (s.exclusiveMaximum !== undefined ? s.exclusiveMaximum - 1 : undefined);
  switch (type) {
    case 'boolean': return true;
    case 'integer': return Math.round(lo ?? (hi !== undefined ? Math.min(1, hi) : 1));
    case 'number': return lo ?? (hi !== undefined ? Math.min(1, hi) : 1);
    case 'array': return Array.from({ length: Math.max(s.minItems ?? 1, 1) }, () => valueFor(s.items ?? {}, name));
    case 'object': {
      const out: Record<string, unknown> = {};
      for (const k of s.required ?? []) out[k] = valueFor(s.properties?.[k] ?? {}, k);
      return out;
    }
    default: {
      if (s.format === 'date') return today(0);
      if (s.format === 'date-time') return new Date().toISOString();
      if (s.format === 'email') return 'tech@example.com';
      if (s.format === 'uri') return 'https://example.com/x';
      let v = `test ${name}`;
      while (v.length < (s.minLength ?? 0)) v += 'x';
      return v;
    }
  }
}

const propAt = (schema: Json, path: string): Json => path.split('.').reduce((s, k) => s?.properties?.[k], schema);

/** `{a: {b: v}}` for a dotted path. */
function nested(path: string, value: unknown): Record<string, unknown> {
  return path.split('.').reduceRight<unknown>((acc, k) => ({ [k]: acc }), value) as Record<string, unknown>;
}
function deepMerge(a: Record<string, unknown>, b: Record<string, unknown>): Record<string, unknown> {
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' ? deepMerge(out[k] as Record<string, unknown>, v as Record<string, unknown>) : v;
  }
  return out;
}
const patchFor = (schema: Json, fields: string[], make: (path: string) => unknown) =>
  fields.reduce<Record<string, unknown>>((acc, f) => deepMerge(acc, nested(f, make(f))), {});

// ---------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------

export async function getJob(h: H, id: string, include = 'transitions,tasks,holds', as: Caller = h.admin): Promise<Json> {
  return ok(await as.req('GET', `/jobs/${id}${include ? `?include=${include}` : ''}`));
}

export async function createJob(h: H, jobType: string, opts: { parentId?: string; location?: boolean; customData?: Record<string, unknown> } = {}): Promise<Json> {
  const n = ++h.seq;
  const body: Json = { jobType, title: `WF test ${jobType} #${n}`, address: { line1: `${n} Test St`, city: 'Austin', state: 'TX' } };
  if (opts.location !== false) body.location = point(-97.74 + (n % 50) / 1000, 30.27);
  if (opts.parentId) body.parentId = opts.parentId;
  if (opts.customData) body.customData = opts.customData;
  const job = await ok(await h.admin.req('POST', '/jobs', body), 201);
  h.names.set(job.id, job.title);
  return job;
}

export async function patchJob(h: H, id: string, patch: Json): Promise<Json> {
  const cur = await getJob(h, id, '');
  return ok(await h.admin.req('PATCH', `/jobs/${id}`, patch, { 'if-match': `"${cur.version}"` }));
}

export async function jobTypeSchema(h: H, jobType: string): Promise<Json> {
  return (await ok(await h.admin.req('GET', `/job-types/${jobType}`))).customFieldSchema;
}

export async function historyOf(h: H, id: string): Promise<Json[]> {
  return (await ok(await h.admin.req('GET', `/jobs/${id}/history?limit=500`))).events;
}

export const FILLABLE = ['requiredInput', 'requiredFields'];
/** What a page treats as a clickable button: allowed, or only waiting for fields the page asks for. */
export const clickable = (t: Json) => t.allowed || (t.failures.length > 0 && t.failures.every((f: Json) => FILLABLE.includes(f.guard)));

// ---------------------------------------------------------------------------
// Guards: satisfy / violate
// ---------------------------------------------------------------------------

export interface Satisfied {
  /** Values for the transition request body's `input` (what requiredInput needs). */
  input: Record<string, unknown>;
}

export interface GuardImpl {
  /** Make the guard true for this job now. */
  satisfy(g: Json, jobId: string, h: H, out: Satisfied): Promise<void>;
  /** Make the guard false. Returns false when that is not possible any more (for example, past evidence in an earlier stage). */
  violate(g: Json, jobId: string, h: H): Promise<boolean>;
}

const listChildren = async (h: H, jobId: string): Promise<Json[]> => (await ok(await h.admin.req('GET', `/jobs?parentId=${jobId}&limit=100`))).items;
const listAssignments = async (h: H, jobId: string): Promise<Json[]> => (await ok(await h.admin.req('GET', `/jobs/${jobId}/assignments`))).items;
const listUsage = async (h: H, jobId: string): Promise<Json[]> => (await ok(await h.admin.req('GET', `/jobs/${jobId}/usage`))).items;
const listAttachments = async (h: H, jobId: string): Promise<Json[]> => (await ok(await h.admin.req('GET', `/jobs/${jobId}/attachments`))).items;

async function bookCrew(h: H, jobId: string) {
  await ok(await h.admin.req('POST', `/jobs/${jobId}/assignments`, { crewId: h.crewId, ...slot(24 + (h.seq % 5), 3), reassignOrg: true }), 201);
}

export async function recordUsage(h: H, jobId: string, pick: { code?: string; kind?: string } = {}) {
  const codes = h.usageCodes.filter((c) => c.active);
  const code = (pick.code ? codes.find((c) => c.code === pick.code) : null) ?? (pick.kind ? codes.find((c) => c.kind === pick.kind) : null) ?? codes[0]!;
  return ok(await h.admin.req('POST', `/jobs/${jobId}/usage`, { code: code.code, quantity: 1, workDate: today(), clientEntryId: `wf-${jobId}-${++h.seq}` }), 201);
}

async function walkToDone(h: H, jobId: string) {
  const job = await getJob(h, jobId, '');
  if (job.stage.category === 'done') return;
  const def = await defOf(h, job.workflow);
  const done = def.stages.find((s) => s.category === 'done')!;
  await advanceTo(h, jobId, done.key);
}

const ATTACHMENT_FILE: Record<string, { contentType: string; filename: string }> = {
  photo: { contentType: 'image/jpeg', filename: 'evidence.jpg' },
  signature: { contentType: 'image/png', filename: 'evidence.png' },
};
const attachmentMatches = (g: Json) => (a: Json) => (!g.kind || a.kind === g.kind) && (!g.tag || a.tags.includes(g.tag));

export const GUARD_IMPLS: Record<string, GuardImpl> = {
  requiredFields: {
    async satisfy(g, jobId, h) {
      const job = await getJob(h, jobId, '');
      const schema = await jobTypeSchema(h, job.jobType);
      await patchJob(h, jobId, { customData: patchFor(schema, g.fields, (f) => valueFor(propAt(schema, f), f)) });
    },
    async violate(g, jobId, h) {
      await patchJob(h, jobId, { customData: patchFor({}, g.fields, () => null) });
      return true;
    },
  },
  requiredInput: {
    async satisfy(g, jobId, h, out) {
      const job = await getJob(h, jobId, '');
      const schema = await jobTypeSchema(h, job.jobType);
      for (const f of g.fields) Object.assign(out.input, deepMerge(out.input, nested(f, propAt(schema, f) ? valueFor(propAt(schema, f), f) : 'test input')));
    },
    async violate() { return true; }, // unmet whenever the request carries no input
  },
  noOpenHolds: {
    async satisfy(g, jobId, h) {
      const holds = (await ok(await h.admin.req('GET', `/jobs/${jobId}/holds?open=true`))).items as Json[];
      const ids = holds.filter((x) => !g.holdTypes || g.holdTypes.includes(x.type)).map((x) => x.id);
      if (ids.length) await ok(await h.admin.req('POST', `/jobs/${jobId}/holds/clear`, { holdIds: ids }));
    },
    async violate(g, jobId, h) {
      await ok(await h.admin.req('POST', `/jobs/${jobId}/holds`, { type: g.holdTypes?.[0] ?? 'zz_probe_hold', reason: 'harness probe' }), 201);
      return true;
    },
  },
  tasksComplete: {
    async satisfy(g, jobId, h) {
      const job = await getJob(h, jobId, 'tasks');
      for (const t of job.tasks as Json[]) {
        const open = t.status === 'open' || t.status === 'in_progress';
        if (open && (g.scope === 'job' || t.stage === job.stage.key) && (!g.department || t.department === g.department)) {
          await ok(await h.admin.req('PATCH', `/tasks/${t.id}`, { status: 'done' }, { 'if-match': `"${t.version}"` }));
        }
      }
    },
    async violate(g, jobId, h) {
      await ok(await h.admin.req('POST', `/jobs/${jobId}/tasks`, { department: g.department ?? 'field_ops', title: 'Harness probe task' }), 201);
      return true;
    },
  },
  fieldIn: {
    async satisfy(g, jobId, h) { await patchJob(h, jobId, { customData: nested(g.field, g.values[0]) }); },
    async violate(g, jobId, h) { await patchJob(h, jobId, { customData: nested(g.field, null) }); return !g.values.includes(undefined); },
  },
  hasLocation: {
    async satisfy(_g, jobId, h) { await patchJob(h, jobId, { location: point() }); },
    async violate(_g, jobId, h) { await patchJob(h, jobId, { location: null }); return true; },
  },
  assignedOrg: {
    async satisfy(_g, jobId, h) { await patchJob(h, jobId, { assignedOrgId: h.utilityOrgId }); },
    // PATCH { assignedOrgId: null } is refused by the API (see the it.fails in workflows-all.test.ts), so unassign directly.
    async violate(_g, jobId, h) {
      await h.env.db.query('UPDATE jobs SET assigned_org_id = NULL, version = version + 1 WHERE id = $1', [jobId]);
      return true;
    },
  },
  hasAssignment: {
    async satisfy(_g, jobId, h) {
      if (!(await listAssignments(h, jobId)).some((a) => a.status !== 'cancelled')) await bookCrew(h, jobId);
    },
    async violate(_g, jobId, h) {
      for (const a of await listAssignments(h, jobId)) {
        if (a.status === 'cancelled') continue;
        if (a.status === 'completed') return false;
        await ok(await h.admin.req('PATCH', `/assignments/${a.id}`, { status: 'cancelled' }, { 'if-match': `"${a.version}"` }));
      }
      return true;
    },
  },
  formSubmitted: {
    async satisfy(g, jobId, h) {
      const tpl = h.templates.get(g.form);
      if (!tpl) throw new Error(`form template '${g.form}' is not published`);
      await ok(await h.admin.req('POST', `/jobs/${jobId}/forms`, { templateKey: g.form, data: valueFor(tpl.schema), clientSubmissionId: `wf-${jobId}-${++h.seq}` }), 200, 201);
    },
    async violate(g, jobId, h) {
      // Submissions are permanent: the guard is unmet only if none counts (none at all, or none since this stage began).
      const job = await getJob(h, jobId, '');
      const subs = (await ok(await h.admin.req('GET', `/jobs/${jobId}/forms?templateKey=${g.form}`))).items as Json[];
      const since = (g.scope ?? 'job') === 'stage' ? Date.parse(job.stage.enteredAt) : -Infinity;
      return !subs.some((s) => Date.parse(s.submittedAt) >= since);
    },
  },
  attachments: {
    async satisfy(g, jobId, h) {
      const job = await getJob(h, jobId, '');
      const since = (g.scope ?? 'job') === 'stage' ? Date.parse(job.stage.enteredAt) : -Infinity;
      const have = (await listAttachments(h, jobId)).filter((a) => attachmentMatches(g)(a) && Date.parse(a.storedAt) >= since).length;
      const file = ATTACHMENT_FILE[g.kind ?? 'document'] ?? { contentType: 'application/pdf', filename: 'evidence.pdf' };
      for (let i = have; i < g.min; i++) {
        const up = await upload(h.admin, jobId, { kind: g.kind ?? 'document', ...file, tags: g.tag ? [g.tag] : undefined });
        if (up.complete?.statusCode !== 200) throw new Error(`upload failed: ${up.start.body} ${up.complete?.body}`);
      }
    },
    async violate(g, jobId, h) {
      for (const a of (await listAttachments(h, jobId)).filter(attachmentMatches(g))) await ok(await h.admin.req('DELETE', `/attachments/${a.id}`));
      return true;
    },
  },
  dependenciesComplete: {
    async satisfy(_g, jobId, h) {
      const deps = (await ok(await h.admin.req('GET', `/jobs/${jobId}/dependencies`))).dependsOn as Json[];
      for (const d of deps) {
        if (d.category === 'cancelled') await ok(await h.admin.req('DELETE', `/jobs/${jobId}/dependencies/${d.jobId}`));
        else if (!d.satisfied) await walkToDone(h, d.jobId);
      }
    },
    async violate(_g, jobId, h) {
      const job = await getJob(h, jobId, '');
      const blocker = await createJob(h, job.jobType);
      await ok(await h.admin.req('PUT', `/jobs/${jobId}/dependencies/${blocker.id}`, {}), 200, 201);
      return true;
    },
  },
  childrenComplete: {
    async satisfy(g, jobId, h) {
      const relevant = async () => (await listChildren(h, jobId)).filter((c) => !g.jobTypes || g.jobTypes.includes(c.jobType));
      for (const c of await relevant()) if (c.stage.category === 'open' || c.stage.category === 'active') await walkToDone(h, c.id);
      const done = (await relevant()).filter((c) => c.stage.category === 'done').length;
      for (let i = done; i < (g.min ?? 1); i++) {
        const kid = await createJob(h, g.jobTypes?.[0] ?? (await leafJobType(h)), { parentId: jobId });
        await walkToDone(h, kid.id);
      }
    },
    async violate(g, jobId, h) {
      const open = (await listChildren(h, jobId)).filter((c) => (!g.jobTypes || g.jobTypes.includes(c.jobType)) && ['open', 'active'].includes(c.stage.category));
      if (!open.length) await createJob(h, g.jobTypes?.[0] ?? (await leafJobType(h)), { parentId: jobId });
      return true;
    },
  },
  usageRecorded: {
    async satisfy(g, jobId, h) {
      const have = (await listUsage(h, jobId)).filter((u) => u.status !== 'rejected' && u.status !== 'deleted' && (!g.kind || u.kind === g.kind) && (!g.code || u.code === g.code)).length;
      for (let i = have; i < (g.min ?? 1); i++) await recordUsage(h, jobId, g);
    },
    async violate(g, jobId, h) {
      let still = false;
      for (const u of await listUsage(h, jobId)) {
        if (u.status === 'deleted' || u.status === 'rejected' || (g.kind && u.kind !== g.kind) || (g.code && u.code !== g.code)) continue;
        if (u.status === 'approved') { still = true; continue; } // approved entries are locked
        await ok(await h.admin.req('DELETE', `/usage/${u.id}`));
      }
      return !still;
    },
  },
  usageReviewed: {
    async satisfy(_g, jobId, h) {
      const ids = (await listUsage(h, jobId)).filter((u) => u.status === 'submitted').map((u) => u.id);
      if (ids.length) {
        const { results } = await ok(await h.admin.req('POST', '/usage/review', { decision: 'approve', ids }));
        const bad = results.filter((r: Json) => !r.ok);
        if (bad.length) throw new Error(`review failed: ${JSON.stringify(bad)}`);
      }
    },
    async violate(_g, jobId, h) { await recordUsage(h, jobId); return true; },
  },
};

// ---------------------------------------------------------------------------
// Satisfying and walking
// ---------------------------------------------------------------------------

export async function transitionEntry(h: H, jobId: string, key: string, as: Caller = h.admin): Promise<Json> {
  const job = await getJob(h, jobId, 'transitions', as);
  const t = (job.transitions as Json[]).find((x) => x.key === key);
  if (!t) throw new Error(`transition '${key}' is not listed on job at stage ${job.stage.key}: ${(job.transitions as Json[]).map((x) => x.key).join(', ')}`);
  return t;
}

/** Makes every guard of `t` true, then checks with the API's own evaluation. Returns the `input` the request needs. */
export async function satisfyAll(h: H, jobId: string, t: TransitionDef): Promise<Record<string, unknown>> {
  const out: Satisfied = { input: {} };
  let remaining: Json[] = [];
  for (let pass = 0; pass < 3; pass++) {
    for (const g of t.guards ?? []) {
      const impl = GUARD_IMPLS[g.type];
      if (!impl) throw new Error(`no satisfy() implementation for guard type '${g.type}'`);
      await impl.satisfy(g, jobId, h, out);
    }
    const entry = await transitionEntry(h, jobId, t.key);
    remaining = entry.failures.filter((f: Json) => f.guard !== 'requiredInput');
    if (!remaining.length) return out.input;
  }
  throw new Error(`could not satisfy '${t.key}': ${JSON.stringify(remaining)}`);
}

export async function takeTransition(h: H, jobId: string, t: TransitionDef, as: Caller = h.admin, input?: Record<string, unknown>) {
  const body = input ?? (await satisfyAll(h, jobId, t));
  const job = await getJob(h, jobId, '');
  const res = await as.req('POST', `/jobs/${jobId}/transitions`, { transition: t.key, input: Object.keys(body).length ? body : undefined }, { 'if-match': `"${job.version}"` });
  if (res.statusCode !== 200) throw new Error(`transition '${t.key}' from ${job.stage.key} failed: ${res.statusCode} ${res.body.slice(0, 500)}`);
  return res.json();
}

/** Drives a job along the workflow (satisfying every guard on the way) until it is in `stage`. */
export async function advanceTo(h: H, jobId: string, stage: string) {
  for (let i = 0; i < 25; i++) {
    const job = await getJob(h, jobId, '');
    if (job.stage.key === stage) return job;
    const def = await defOf(h, job.workflow);
    const path = pathTo(def, job.stage.key, stage);
    if (!path) throw new Error(`no route from '${job.stage.key}' to '${stage}' in workflow ${job.workflow.key}`);
    await takeTransition(h, jobId, path[0]!);
  }
  throw new Error(`gave up reaching '${stage}'`);
}

// ---------------------------------------------------------------------------
// Actions: before/after snapshots
// ---------------------------------------------------------------------------

export interface Snapshot {
  tasks: Json[];
  openHolds: Json[];
  children: Json[];
  events: Json[];
  seq: number;
}

export async function snapshot(h: H, jobId: string): Promise<Snapshot> {
  const [job, events, children] = await Promise.all([getJob(h, jobId, 'tasks,holds'), historyOf(h, jobId), listChildren(h, jobId)]);
  return { tasks: job.tasks, openHolds: (job.holds as Json[]).filter((x) => x.open), children, events, seq: events.at(-1)?.sequence ?? 0 };
}

/**
 * Makes a transition's `clearHolds` / `cancelOpenTasks` observable by planting something for them to act on,
 * unless a guard of the same transition would be tripped by it.
 */
export async function plantActionProbes(h: H, jobId: string, t: TransitionDef) {
  const guards = t.guards ?? [];
  for (const a of t.actions ?? []) {
    if (a.type === 'clearHolds' && !guards.some((g) => g.type === 'noOpenHolds')) {
      await ok(await h.admin.req('POST', `/jobs/${jobId}/holds`, { type: a.holdTypes?.[0] ?? 'zz_probe_hold', reason: 'harness probe' }), 201);
    }
    if (a.type === 'cancelOpenTasks' && !guards.some((g) => g.type === 'tasksComplete')) {
      await ok(await h.admin.req('POST', `/jobs/${jobId}/tasks`, { department: 'field_ops', title: 'Harness probe task' }), 201);
    }
  }
}

/** Fills `{number}`, `{title}`... the way the notify action does (only what a test can know). */
const fillMessage = (m: string, job: Json) => m.replaceAll('{number}', job.number).replaceAll('{title}', job.title);

/**
 * Asserts that each action ran: tasks created, holds added or cleared, tasks cancelled, child jobs created,
 * sends and notifications recorded as events. `expectFn` is vitest's `expect`, passed in to keep this file framework-free.
 */
export async function checkActions(
  h: H, actions: Json[], jobId: string, before: Snapshot, after: Snapshot, stage: string,
  expectFn: (v: unknown, msg?: string) => Json,
) {
  const job = await getJob(h, jobId, '');
  const newTasks = after.tasks.filter((t) => !before.tasks.some((b) => b.id === t.id));
  const newEvents = after.events.filter((e) => e.sequence > before.seq);
  const eventsOf = (type: string) => newEvents.filter((e) => e.type === type);
  const usedTasks = new Set<string>();
  const wantedChildren: Json[] = [];

  for (const a of actions) {
    switch (a.type) {
      case 'createTask': {
        const hit = newTasks.find((t) => !usedTasks.has(t.id) && t.title === a.title && t.department === a.department);
        expectFn(hit, `createTask '${a.title}' (${a.department}) created a task`).toBeTruthy();
        usedTasks.add(hit.id);
        expectFn(hit.status).toBe('open');
        expectFn(hit.stage, `task '${a.title}' is attached to the stage the job moved to`).toBe(stage);
        if (a.dueInHours) expectFn(hit.dueAt, `task '${a.title}' has a due time`).toBeTruthy();
        break;
      }
      case 'addHold': {
        const hit = after.openHolds.find((x) => x.type === a.holdType && !before.openHolds.some((b) => b.id === x.id));
        expectFn(hit, `addHold '${a.holdType}' put a new hold on the job`).toBeTruthy();
        if (a.reason) expectFn(hit.reason).toBe(a.reason);
        if (a.ownerDepartment) expectFn(hit.ownerDepartment).toBe(a.ownerDepartment);
        expectFn(job.openHoldTypes, 'the job shows as on hold').toContain(a.holdType);
        break;
      }
      case 'clearHolds': {
        const was = before.openHolds.filter((x) => !a.holdTypes || a.holdTypes.includes(x.type));
        const left = after.openHolds.filter((x) => !a.holdTypes || a.holdTypes.includes(x.type) );
        // A hold added by an addHold in the same transition (later) is not ours to judge.
        const readded = actions.some((o) => o.type === 'addHold' && (!a.holdTypes || a.holdTypes.includes(o.holdType)));
        if (!readded) expectFn(left, 'clearHolds left no matching hold open').toEqual([]);
        expectFn(eventsOf('hold.cleared').length, 'each cleared hold is in the history').toBeGreaterThanOrEqual(was.length);
        break;
      }
      case 'cancelOpenTasks': {
        const created = new Set(newTasks.map((t) => t.id));
        const stillOpen = after.tasks.filter((t) => ['open', 'in_progress'].includes(t.status) && !created.has(t.id));
        expectFn(stillOpen, 'cancelOpenTasks left no earlier task open').toEqual([]);
        break;
      }
      case 'send': {
        const sent = eventsOf('job.sent').filter((e) => e.data.target === a.target);
        expectFn(sent.length, `send → '${a.target}' is recorded as a job.sent event`).toBeGreaterThanOrEqual(1);
        break;
      }
      case 'notify': {
        const want = fillMessage(a.message, job);
        const hit = eventsOf('job.notified').find((e) => e.data.message === want || (e.data.message as string).startsWith(want.split('{')[0]!));
        expectFn(hit, `notify '${a.message}' is recorded as a job.notified event`).toBeTruthy();
        expectFn(hit.data.message, 'placeholders are filled in').not.toMatch(/\{[a-z]+\}/);
        expectFn(hit.data.urgent).toBe(a.urgent === true);
        if (a.to.assignedCrew) {
          const bookings = await listAssignments(h, jobId);
          if (bookings.some((b) => !['cancelled', 'completed'].includes(b.status))) {
            const mine = (await ok(await h.crewTech.req('GET', '/me/notifications?limit=200'))).items as Json[];
            expectFn(mine.some((n) => n.jobId === jobId && n.message === hit.data.message), 'the booked crew got the alert in the field app').toBe(true);
          }
        }
        break;
      }
      case 'createChildJobs': {
        for (const c of a.jobs) wantedChildren.push(c);
        for (const spec of a.jobs) {
          const title = `${spec.title} – ${job.title}`;
          const kid = after.children.find((c) => c.title === title);
          expectFn(kid, `child '${spec.key}' (${spec.jobType}) exists`).toBeTruthy();
          expectFn(kid.jobType).toBe(spec.jobType);
          expectFn(kid.parentId).toBe(jobId);
          const deps = (await ok(await h.admin.req('GET', `/jobs/${kid.id}/dependencies`))).dependsOn as Json[];
          expectFn(deps.length, `child '${spec.key}' waits on its dependsOn`).toBe((spec.dependsOn ?? []).length);
        }
        break;
      }
      default:
        throw new Error(`no checker for action type '${a.type}': add one to checkActions`);
    }
  }
  return { newEvents };
}

// ---------------------------------------------------------------------------
// Crews / orgs for the page-action tests
// ---------------------------------------------------------------------------

export async function contractorOrg(h: H, key: string) {
  return orgId(h.env.db, key);
}

/** Action types checkActions() knows how to verify; the suite fails if the schema grows one that is not here. */
export const CHECKED_ACTIONS = ['createTask', 'addHold', 'clearHolds', 'cancelOpenTasks', 'send', 'notify', 'createChildJobs'];
