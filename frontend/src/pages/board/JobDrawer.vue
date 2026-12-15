<script setup lang="ts">
// The job drawer: next steps, details, bookings, holds, T&M, history, tasks and the notes thread.
// It loads the job itself and reloads after any change; `changed` tells the board to reload too.
import { computed, ref, shallowRef, watch } from 'vue';
import { api, ifMatch, type Answer } from '@/shared/api';
import { useMe } from '@/shared/app';
import NotesThread from '@/shared/components/NotesThread.vue';
import { confirmDialog, askFields } from '@/shared/dialogs';
import { fieldsFromSchema, type JsonSchema } from '@/shared/fields';
import { addressText, fmtDateTime, humanize } from '@/shared/format';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';
import DrawerHistory from './DrawerHistory.vue';
import DrawerHolds from './DrawerHolds.vue';
import DrawerSteps from './DrawerSteps.vue';
import DrawerUsage from './DrawerUsage.vue';
import { fmtTime, slaInfo, type Assignment, type CrewRow, type FullJob, type UsageEntry } from './util';

type JobTypeFull = Answer<'/job-types/{key}', 'get'>;
type Task = NonNullable<FullJob['tasks']>[number];
type HistoryEvent = Answer<'/jobs/{id}/history', 'get'>['events'][number];

const props = defineProps<{ jobId: string; crews: CrewRow[] }>();
const emit = defineEmits<{ close: []; changed: []; book: [job: FullJob] }>();
const me = useMe();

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
watch(() => props.jobId, () => load(), { immediate: true });
defineExpose({ reload: () => load(true) });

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
      <h2 id="drawer-title">{{ job?.number }}</h2>
      <button id="drawer-close" type="button" aria-label="Close" @click="emit('close')">✕</button>
    </header>
    <div id="drawer-body">
      <p v-if="loading" class="loading">Loading…</p>
      <p v-else-if="failure" class="error">{{ failure }}</p>
      <template v-else-if="job">
        <p class="drawer-links"><a :href="`/workorders/#job=${job.id}`">Open full job page →</a></p>
        <div>
          <h3>{{ job.title }}</h3>
          <dl class="kv">
            <dt>Type</dt><dd>{{ humanize(job.jobType) }}</dd>
            <dt>Stage</dt><dd>{{ job.stage.name }}{{ job.stage.department ? ` (${job.stage.department})` : '' }}</dd>
            <dt>Priority</dt><dd>{{ job.priority }}</dd>
            <dt>SLA due</dt><dd>{{ job.stage.slaDueAt && sla ? `${fmtDateTime(job.stage.slaDueAt)} (${sla.text})` : '—' }}</dd>
            <dt>Address</dt><dd>{{ addressText(job.address) || '—' }}</dd>
            <dt>External</dt><dd>{{ job.externalRefs.map((r) => `${r.system}:${r.externalId}`).join(', ') || '—' }}</dd>
          </dl>
          <p v-if="job.description" class="job-description">{{ job.description }}</p>
        </div>

        <div class="section">
          <h3>Job details</h3>
          <div>
            <dl v-if="filled.length" class="kv"><template v-for="f in filled" :key="f.name"><dt>{{ f.label }}</dt><dd>{{ show(f, customData[f.name]) }}</dd></template></dl>
            <p v-else class="muted">{{ specs.length ? 'Nothing filled in yet.' : 'This job type has no extra fields.' }}</p>
            <button v-if="specs.length" class="small" type="button" @click="editDetails">Edit details…</button>
          </div>
        </div>

        <div class="section">
          <h3>Crew bookings</h3>
          <ul v-if="assignments.length" class="list">
            <li v-for="a in assignments" :key="a.id">
              {{ crewName(a.crewId) }} · {{ new Date(a.windowStart).toLocaleString() }} → {{ fmtTime(new Date(a.windowEnd)) }} · {{ humanize(a.status) }}
              <button v-if="['scheduled', 'en_route'].includes(a.status)" class="small danger" type="button" @click="cancelAssignment(a)">Cancel booking…</button>
              <span v-if="a.notes" class="muted small block">{{ a.notes }}</span>
            </li>
          </ul>
          <p v-else class="muted">Not booked yet. Drag it onto a crew and day, or use Book crew….</p>
          <button class="small" type="button" style="margin-top: 6px" @click="emit('book', job)">Book crew…</button>
        </div>

        <DrawerSteps :job="job" :schema="schema" @changed="changed" />
        <DrawerHolds :job="job" @changed="changed" />
        <DrawerUsage :usage="usage" :role="me.role" @changed="changed" />
        <DrawerHistory :events="history" />

        <div class="section">
          <h3>Tasks ({{ openTasks }} open)</h3>
          <ul v-if="job.tasks?.length" class="list">
            <li v-for="t in job.tasks" :key="t.id">
              [{{ humanize(t.status) }}] {{ t.title }} · {{ t.department }}
              <template v-for="[status, label] in NEXT_TASK[t.status] ?? []" :key="status"> <button class="small" type="button" @click="setTaskStatus(t, status)">{{ label }}</button></template>
            </li>
          </ul>
          <p v-else class="muted">None</p>
        </div>

        <div class="section"><NotesThread :key="job.id" :job-id="job.id" :me="me" /></div>
      </template>
    </div>
  </aside>
</template>
