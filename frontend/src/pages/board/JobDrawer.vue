<script setup lang="ts">
// The job drawer: next steps, details, bookings, holds, T&M, history, tasks and the notes thread.
// It loads the job itself and reloads after any change; `changed` tells the board to reload too.
import { computed, ref, shallowRef, watch } from 'vue';
import { api, ifMatch, type Answer } from '@/shared/api';
import { ownsDepartment, useCan, useMe } from '@/shared/app';
import NotesThread from '@/shared/components/NotesThread.vue';
import { confirmDialog, askFields } from '@/shared/dialogs';
import { fieldsFromSchema, type JsonSchema } from '@/shared/fields';
import { addressText, cap, fmtDateTime, fmtWindow, humanize } from '@/shared/format';
import { deptLabel, typeLabel } from './labels';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';
import DrawerHistory from './DrawerHistory.vue';
import DrawerHolds from './DrawerHolds.vue';
import DrawerSteps from './DrawerSteps.vue';
import DrawerUsage from './DrawerUsage.vue';
import TabBar from '@/shared/components/TabBar.vue';
import type { MoveTarget } from './MoveDialog.vue';
import { slaInfo, type Assignment, type CrewRow, type FullJob, type UsageEntry } from './util';

type JobTypeFull = Answer<'/job-types/{key}', 'get'>;
type Task = NonNullable<FullJob['tasks']>[number];
type HistoryEvent = Answer<'/jobs/{id}/history', 'get'>['events'][number];

const props = defineProps<{ jobId: string; crews: CrewRow[] }>();
const emit = defineEmits<{ close: []; changed: []; book: [job: FullJob]; move: [booking: MoveTarget & { version: number }] }>();
const me = useMe();
// What this person may change; the API refuses the rest, so those controls are not shown at all.
const can = useCan();
// A department lead changes only jobs that are with one of their departments; others they can view.
const owned = computed(() => ownsDepartment(me, job.value?.stage.department));
const canWrite = computed(() => can('jobs:write') && owned.value);
const canMove = computed(() => can('jobs:transition') && owned.value);
/** Why nothing here can be changed, in one quiet line (empty when something can). */
const readOnlyNote = computed(() => {
  if (canWrite.value || canMove.value) return '';
  if (!owned.value && job.value?.stage.department) return `View only: this job is with ${deptLabel(job.value.stage.department)}, not your department.`;
  return 'Read-only access';
});
const heading = ref<HTMLElement | null>(null);

const jobTypes = new Map<string, Promise<JobTypeFull | null>>();
/** The job type (with its field schema), fetched once per page load. */
const jobTypeOf = (key: string) => {
  if (!jobTypes.has(key)) jobTypes.set(key, api.get('/job-types/{key}', { path: { key } }).then((r) => r.data).catch(() => null));
  return jobTypes.get(key)!;
};

const job = shallowRef<FullJob | null>(null);
const assignments = shallowRef<Assignment[]>([]);
const usage = shallowRef<UsageEntry[]>([]);
const history = shallowRef<HistoryEvent[]>([]);
const jt = shallowRef<JobTypeFull | null>(null);
const loading = ref(true);
const failure = ref('');

const schema = computed(() => (jt.value?.customFieldSchema ?? null) as JsonSchema | null);
const specs = computed(() => (schema.value ? fieldsFromSchema(schema.value) : []));
const customData = computed(() => (job.value?.customData ?? {}) as Record<string, unknown>);
const filled = computed(() => specs.value.filter((f) => ![undefined, null, ''].includes(customData.value[f.name] as never)));
const openTasks = computed(() => (job.value?.tasks ?? []).filter((t) => t.status === 'open' || t.status === 'in_progress').length);
const crewName = (id: string) => props.crews.find((c) => c.id === id)?.name ?? id;
const sla = computed(() => (job.value ? slaInfo(job.value) : null));
const live = computed(() => assignments.value.filter((a) => !['cancelled', 'completed'].includes(a.status)));
const openHolds = computed(() => (job.value?.holds ?? []).filter((h) => h.open).length);
const usageWaiting = computed(() => usage.value.filter((u) => u.status === 'submitted').length);

// Overview holds what a dispatcher acts on; the rest is a tab away.
type Tab = 'overview' | 'notes' | 'usage' | 'history';
const tab = ref<Tab>('overview');
const tabs = computed(() => [
  { key: 'overview', label: 'Overview' },
  { key: 'notes', label: 'Notes' },
  { key: 'usage', label: 'T&M', count: usageWaiting.value ? String(usageWaiting.value) : undefined },
  { key: 'history', label: 'History' },
]);

function show(f: { type: string }, v: unknown): string {
  if (f.type === 'boolean') return v ? 'Yes' : 'No';
  if (f.type === 'enum') return humanize(String(v));
  if (f.type === 'datetime') return fmtDateTime(String(v));
  if (Array.isArray(v) || typeof v === 'object') return `${Array.isArray(v) ? v.length : 1} item(s)`;
  return String(v);
}

let seq = 0;
/** Loads (or reloads) the job. `quiet` keeps the current content on screen while it refreshes. */
async function load(quiet = false) {
  const mine = ++seq;
  const id = props.jobId;
  if (!quiet) { loading.value = true; job.value = null; }
  failure.value = '';
  try {
    const [{ data: j }, { data: asg }, u, h] = await Promise.all([
      api.get('/jobs/{id}', { path: { id }, query: { include: 'tasks,holds,transitions' } }),
      api.get('/jobs/{id}/assignments', { path: { id } }),
      api.get('/jobs/{id}/usage', { path: { id } }).then((r) => r.data.items).catch(() => [] as UsageEntry[]),
      api.get('/jobs/{id}/history', { path: { id }, query: { limit: 500 } }).then((r) => r.data.events).catch(() => [] as HistoryEvent[]),
    ]);
    const type = await jobTypeOf(j.jobType);
    if (mine !== seq) return;
    job.value = j as FullJob;
    assignments.value = asg.items;
    usage.value = u as UsageEntry[];
    history.value = h;
    jt.value = type;
  } catch (err) {
    if (mine === seq) failure.value = describeError(err);
  } finally {
    if (mine === seq) loading.value = false;
  }
}
watch(() => props.jobId, () => { tab.value = 'overview'; void load(); }, { immediate: true });
defineExpose({ reload: () => load(true), focusHeading: () => heading.value?.focus() });

function move(a: Assignment) {
  const j = job.value;
  if (!j) return;
  emit('move', { id: a.id, crewId: a.crewId, windowStart: a.windowStart, windowEnd: a.windowEnd, version: a.version, job: { id: j.id, number: j.number, title: j.title, department: j.stage.department ?? null } });
}

/** After a change here: reload the drawer and tell the board. */
function changed() {
  void load(true);
  emit('changed');
}

async function cancelAssignment(a: Assignment) {
  if (!(await confirmDialog({ title: 'Cancel this crew booking?', okLabel: 'Cancel booking', cancelLabel: 'Keep booking', danger: true }))) return;
  try {
    await api.patch('/assignments/{id}', { path: { id: a.id }, body: { status: 'cancelled' }, headers: ifMatch(a.version) });
    toast('Booking cancelled');
  } catch (err) { toast(describeError(err), 'err'); }
  changed();
}

const NEXT_TASK: Record<string, [string, string][]> = {
  open: [['in_progress', 'Start task'], ['done', 'Mark done']],
  in_progress: [['done', 'Mark done'], ['open', 'Reopen task']],
  done: [['open', 'Reopen task']],
};
async function setTaskStatus(t: Task, status: string) {
  try {
    await api.patch('/tasks/{id}', { path: { id: t.id }, body: { status: status as 'open' }, headers: ifMatch(t.version) });
  } catch (err) {
    const stale = (err as { status?: number }).status === 412;
    toast(stale ? 'That task changed. Showing the latest.' : describeError(err), stale ? 'warn' : 'err');
  }
  void load(true);
}

async function editDetails() {
  const j = job.value;
  if (!j) return;
  const values = await askFields(`${j.number}: details`, specs.value.map((f) => ({ ...f, required: false })), { initial: customData.value, okLabel: 'Save details' });
  if (!values) return;
  // Merge patch: fields that were emptied are removed.
  const patch: Record<string, unknown> = { ...values };
  for (const f of specs.value) if (!(f.name in values) && customData.value[f.name] !== undefined) patch[f.name] = null;
  try {
    await api.patch('/jobs/{id}', { path: { id: j.id }, body: { customData: patch }, headers: ifMatch(j.version) });
    toast(`${j.number}: details saved`);
  } catch (err) {
    toast((err as { status?: number }).status === 412 ? 'The job changed since you opened it. Showing the latest.' : describeError(err), 'err');
  }
  changed();
}
</script>

<template>
  <aside id="drawer" class="drawer" aria-labelledby="drawer-title">
    <header>
      <div class="drawer-head">
        <span class="drawer-num">{{ job?.number ?? 'Job' }}</span>
        <h2 id="drawer-title" ref="heading" tabindex="-1">{{ job?.title ?? (loading ? 'Loading…' : 'Job') }}</h2>
        <div v-if="job" class="drawer-chips">
          <span class="chip prio" :class="`prio-${job.priority}`">{{ cap(job.priority) }}</span>
          <span class="chip">{{ job.stage.name }}</span>
          <span v-if="sla" class="chip sla" :class="sla.cls" :title="`SLA due ${fmtDateTime(sla.due)}`">{{ sla.text }}</span>
          <span v-if="openHolds" class="chip hold">On hold</span>
        </div>
      </div>
      <button id="drawer-close" type="button" class="icon" aria-label="Close job panel" title="Close (Esc)" @click="emit('close')">✕</button>
    </header>
    <div id="drawer-body">
      <p v-if="loading" class="loading muted">Loading…</p>
      <p v-else-if="failure" class="error" role="alert">{{ failure }} <button class="small" type="button" @click="load()">Try again</button></p>
      <template v-else-if="job">
        <TabBar v-model="tab" :tabs="tabs" label="Job sections" class="drawer-tabs" />

        <template v-if="tab === 'overview'">
          <p v-if="readOnlyNote" id="drawer-readonly" class="muted small readonly-note">{{ readOnlyNote }}</p>
          <DrawerSteps :job="job" :schema="schema" :booked="live.length > 0" :can-book="canWrite" :can-move="canMove" @changed="changed" @book="emit('book', job)" />

          <section v-if="assignments.length" class="section">
            <h3>Crew</h3>
            <ul class="plain-list">
              <li v-for="a in assignments" :key="a.id" class="row" :class="{ past: ['cancelled', 'completed'].includes(a.status) }">
                <div>
                  <strong>{{ crewName(a.crewId) }}</strong>
                  <div class="muted small">{{ fmtWindow(a.windowStart, a.windowEnd) }}<template v-if="a.status !== 'scheduled'"> · {{ cap(humanize(a.status)) }}</template></div>
                  <div v-if="a.notes" class="muted small">{{ a.notes }}</div>
                </div>
                <span v-if="canWrite && ['scheduled', 'en_route'].includes(a.status)" class="row-actions">
                  <button v-if="a.status === 'scheduled'" class="small" type="button" :aria-label="`Move booking: ${crewName(a.crewId)}, ${fmtWindow(a.windowStart, a.windowEnd)}`" @click="move(a)">Move…</button>
                  <button class="small quiet danger" type="button" @click="cancelAssignment(a)">Cancel booking…</button>
                </span>
              </li>
            </ul>
            <button v-if="canWrite && live.length" class="small" type="button" @click="emit('book', job)">Book another crew…</button>
          </section>

          <DrawerHolds :job="job" :can-write="canWrite" @changed="changed" />

          <section class="section">
            <h3>About</h3>
            <dl class="kv">
              <dt>Type</dt><dd>{{ typeLabel(job.jobType) }}</dd>
              <dt>Stage</dt><dd>{{ job.stage.name }}{{ job.stage.department ? ` · ${deptLabel(job.stage.department)}` : '' }}</dd>
              <dt>SLA due</dt><dd>{{ job.stage.slaDueAt && sla ? fmtDateTime(job.stage.slaDueAt) : 'No SLA at this stage' }}</dd>
              <dt>Address</dt><dd>{{ addressText(job.address) || '—' }}</dd>
              <template v-if="job.externalRefs.length"><dt>External</dt><dd>{{ job.externalRefs.map((r) => `${r.system}:${r.externalId}`).join(', ') }}</dd></template>
            </dl>
            <p v-if="job.description" class="job-description">{{ job.description }}</p>
          </section>

          <details v-if="specs.length" class="section disclosure" :open="filled.length > 0">
            <summary><h3>Job details</h3> <span class="muted small">{{ filled.length }} of {{ specs.length }} filled</span></summary>
            <dl v-if="filled.length" class="kv"><template v-for="f in filled" :key="f.name"><dt>{{ f.label }}</dt><dd>{{ show(f, customData[f.name]) }}</dd></template></dl>
            <p v-else class="muted small">Nothing filled in yet. Steps ask for these when they need them.</p>
            <button v-if="canWrite" class="small" type="button" @click="editDetails">Edit details…</button>
          </details>

          <details v-if="job.tasks?.length" class="section disclosure" :open="openTasks > 0">
            <summary><h3>Tasks</h3> <span class="muted small">{{ openTasks }} open of {{ job.tasks.length }}</span></summary>
            <ul class="plain-list">
              <li v-for="t in job.tasks" :key="t.id" class="row">
                <div>
                  <span :class="{ done: t.status === 'done' }">{{ t.title }}</span>
                  <div class="muted small">{{ cap(humanize(t.status)) }} · {{ deptLabel(t.department) }}</div>
                </div>
                <span v-if="can('jobs:write') && ownsDepartment(me, t.department)" class="row-actions"><button v-for="[status, label] in NEXT_TASK[t.status] ?? []" :key="status" class="small" type="button" @click="setTaskStatus(t, status)">{{ label }}</button></span>
              </li>
            </ul>
          </details>

          <p class="drawer-links"><a :href="`/workorders/#job=${job.id}`">Open full job page →</a></p>
        </template>

        <div v-else-if="tab === 'notes'" class="section"><NotesThread :key="job.id" :job-id="job.id" :me="me" /></div>
        <DrawerUsage v-else-if="tab === 'usage'" :usage="usage" :role="me.role" @changed="changed" />
        <DrawerHistory v-else :events="history" />
      </template>
    </div>
  </aside>
</template>
