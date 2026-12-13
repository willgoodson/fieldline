// Helpers shared by the job list and the job page.
import { api, el, humanize } from '/shared/app.js';

export const cap = (t) => String(t ?? '').replace(/^./, (c) => c.toUpperCase());

/** The job's address as one line (known keys in a sensible order, then anything else). */
export { addressText } from '/shared/app.js';

/** SLA state for a chip: overdue, due soon (within 4 h) or fine. A paused clock (on hold) is shown as paused. */
export function slaInfo(job) {
  const due = job?.stage?.slaDueAt;
  if (!due || !['open', 'active'].includes(job.stage.category)) return null;
  const mins = Math.round((Date.parse(due) - Date.now()) / 60_000);
  const abs = Math.abs(mins);
  const span = abs >= 2880 ? `${Math.round(abs / 1440)} d` : abs >= 60 ? `${Math.round(abs / 60)} h` : `${abs} min`;
  if (mins < 0) return { due, mins, text: `Overdue ${span}`, cls: 'overdue' };
  return { due, mins, text: mins < 240 ? `Due in ${span}` : `${span} left`, cls: mins < 240 ? 'soon' : 'ok' };
}

export function slaChip(job) {
  const s = slaInfo(job);
  if (!s) return el('span', { class: 'muted-2' }, '—');
  return el('span', { class: `chip sla ${s.cls}`, title: `SLA due ${new Date(s.due).toLocaleString()}${job.onHold ? ' (clock paused while on hold)' : ''}` }, s.text);
}

export const priorityChip = (p) => el('span', { class: `chip prio p-${p}` }, cap(p));

export const fmtWindow = (start, end) => {
  const s = new Date(start), e = new Date(end);
  const day = s.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
  const t = (d) => d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return `${day} ${t(s)}–${t(e)}`;
};

export const relTime = (iso) => {
  if (!iso) return '—';
  const mins = Math.round((Date.now() - Date.parse(iso)) / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  if (mins < 1440) return `${Math.round(mins / 60)} h ago`;
  if (mins < 14 * 1440) return `${Math.round(mins / 1440)} d ago`;
  return new Date(iso).toLocaleDateString([], { dateStyle: 'medium' });
};

// Reference data, fetched once per page load. Each is optional: a failure leaves it empty.
const once = new Map();
const cached = (key, fn) => {
  if (!once.has(key)) once.set(key, fn().catch(() => []));
  return once.get(key);
};
export const ref = {
  jobTypes: () => cached('jobTypes', async () => (await api('GET', '/job-types')).data.items),
  departments: () => cached('departments', async () => (await api('GET', '/departments')).data.items),
  crews: () => cached('crews', async () => (await api('GET', '/crews')).data.items),
  /** Every stage of every workflow's latest published version: [{ key, name, workflow }]. */
  stages: () => cached('stages', async () => {
    const wfs = (await api('GET', '/workflows')).data.items;
    const defs = await Promise.all(wfs.map(async (w) => {
      const v = [...w.versions].reverse().find((x) => x.status === 'published');
      if (!v) return null;
      try { return { wf: w, def: (await api('GET', `/workflows/${w.key}/versions/${v.version}`)).data.definition }; } catch { return null; }
    }));
    return defs.filter(Boolean).flatMap(({ wf, def }) => (def.stages ?? []).map((s) => ({ key: s.key, name: s.name, workflow: wf.name })));
  }),
};

export async function jobTypeOf(key) {
  return (await ref.jobTypes()).find((t) => t.key === key) ?? null;
}
export async function jobTypeName(key) {
  return (await jobTypeOf(key))?.name ?? cap(humanize(key));
}
export async function crewName(id) {
  return (await ref.crews()).find((c) => c.id === id)?.name ?? id;
}
export async function departmentName(key) {
  if (!key) return '';
  return (await ref.departments()).find((d) => d.key === key)?.name ?? cap(humanize(key));
}

/** What the signed-in person may do, as far as the page can tell (the API has the last word). */
export function abilities(me, job) {
  const writes = me.scopes.includes('jobs:write') && me.role !== 'read_only';
  const ownDept = me.role !== 'department_lead' || !me.departments?.length || !job?.stage?.department || me.departments.includes(job.stage.department);
  const open = job ? ['open', 'active'].includes(job.stage.category) : true;
  return {
    editJob: writes && ownDept && open && !['technician', 'contractor'].includes(me.role),
    editDetails: writes && ownDept && open,
    holds: writes && ownDept && open,
    tasks: writes,
    taskDept: (dept) => writes && (!['technician', 'contractor', 'department_lead'].includes(me.role) || !me.departments?.length || me.departments.includes(dept)),
    transition: me.scopes.includes('jobs:transition') && me.role !== 'read_only',
    reviewUsage: ['admin', 'dispatcher', 'department_lead'].includes(me.role),
  };
}
