<script setup lang="ts">
// The full job page: everything about one job, and every change the signed-in person may make to it.
// It loads the job and what hangs off it, and reloads after any change (each section emits `changed`).
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import { api } from '@/shared/api';
import { useMe } from '@/shared/app';
import MoreMenu from '@/shared/components/MoreMenu.vue';
import NotesThread from '@/shared/components/NotesThread.vue';
import TabBar, { type TabItem } from '@/shared/components/TabBar.vue';
import type { Attachment, FormSubmission } from '@/shared/evidence';
import { cap, humanize, relTime } from '@/shared/format';
import type { JsonSchema } from '@/shared/fields';
import { describeError } from '@/shared/problem';
import { departmentName, jobTypeOf, loadReference, type JobType } from '@/shared/reference';
import { toast } from '@/shared/toast';
import PriorityChip from './PriorityChip.vue';
import BookingsSection from './sections/BookingsSection.vue';
import DependenciesSection from './sections/DependenciesSection.vue';
import DetailsSection from './sections/DetailsSection.vue';
import EvidenceSection from './sections/EvidenceSection.vue';
import HistorySection from './sections/HistorySection.vue';
import HoldsSection from './sections/HoldsSection.vue';
import JobSection from './sections/JobSection.vue';
import RefsSection from './sections/RefsSection.vue';
import RelatedSection from './sections/RelatedSection.vue';
import StepsSection from './sections/StepsSection.vue';
import TasksSection from './sections/TasksSection.vue';
import UsageSection from './sections/UsageSection.vue';
import SlaChip from './SlaChip.vue';
import { abilities, type Assignment, type FullJob, type Job, type JobEvent, type JobListItem, type UsageEntry } from './util';
import WorkOrderPrint, { type PrintNote } from './WorkOrderPrint.vue';

const props = defineProps<{ id: string; locate?: boolean }>();
const emit = defineEmits<{ back: []; located: [] }>();
const me = useMe();

interface JobData {
  job: FullJob;
  assignments: Assignment[];
  usage: UsageEntry[] | null;
  history: JobEvent[] | null;
  attachments: Attachment[] | null;
  forms: FormSubmission[] | null;
  children: JobListItem[];
  parent: Job | null;
  jt: JobType | null;
}

const data = shallowRef<JobData | null>(null);
const failure = ref<{ notFound: boolean; text: string } | null>(null);
let token = 0;

/** Every event in the job's history (oldest first), following the cursor. */
async function allHistory(id: string): Promise<JobEvent[]> {
  const events: JobEvent[] = [];
  let after: number | undefined;
  for (let i = 0; i < 20; i++) {
    const { data: page } = await api.get('/jobs/{id}/history', { path: { id }, query: { limit: 500, ...(after ? { after } : {}) } });
    events.push(...page.events);
    if (!page.nextCursor) break;
    after = Number(page.nextCursor);
  }
  return events;
}

/** Loads everything for the job. A reload keeps what is on screen and the scroll position; a different job starts fresh. */
async function load(fresh: boolean) {
  const mine = ++token;
  if (fresh) { data.value = null; failure.value = null; window.scrollTo(0, 0); }
  const id = props.id;
  try {
    await loadReference();
    const { data: job } = await api.get('/jobs/{id}', { path: { id }, query: { include: 'tasks,holds,transitions' } });
    const opt = <T, F>(p: Promise<T>, fallback: F) => p.catch(() => fallback);
    const [assignments, usage, history, attachments, forms, children, parent] = await Promise.all([
      opt(api.get('/jobs/{id}/assignments', { path: { id } }).then((r) => r.data.items), [] as Assignment[]),
      opt(api.get('/jobs/{id}/usage', { path: { id } }).then((r) => r.data.items), null),
      opt(allHistory(id), null),
      opt(api.get('/jobs/{id}/attachments', { path: { id } }).then((r) => r.data.items), null),
      opt(api.get('/jobs/{id}/forms', { path: { id } }).then((r) => r.data.items), null),
      opt(api.get('/jobs', { query: { parentId: id, limit: 200, category: 'open,active,done,cancelled' } }).then((r) => r.data.items), [] as JobListItem[]),
      job.parentId ? opt(api.get('/jobs/{id}', { path: { id: job.parentId } }).then((r) => r.data), null) : Promise.resolve(null),
    ]);
    if (mine !== token) return;
    const scroll = window.scrollY;
    data.value = { job: job as FullJob, assignments, usage, history, attachments, forms, children, parent, jt: jobTypeOf(job.jobType) };
    failure.value = null;
    document.title = `${job.number} · Work orders · Fieldline`;
    if (!fresh) void nextTick(() => window.scrollTo(0, scroll));
  } catch (err) {
    if (mine !== token) return;
    const notFound = (err as { status?: number }).status === 404;
    data.value = null;
    failure.value = { notFound, text: notFound ? 'It may not exist, or it is not visible to you.' : describeError(err) };
  }
}

watch(() => props.id, () => load(true), { immediate: true });
const reload = () => load(false);
onBeforeUnmount(() => { token++; });

// The page shows one section at a time under the next steps; bookings and holds stay beside it.
const tab = ref('overview');
const siteSection = ref<InstanceType<typeof JobSection> | null>(null);
/** "Add location…" from Next step: show the Site section and open its editor at the address. */
async function addLocation() {
  tab.value = 'overview';
  await nextTick();
  await siteSection.value?.startLocation();
}
// A link with &locate=1 opens the job straight into the location editor, once.
watch([() => props.locate, () => data.value?.job.id], async ([want, loaded]) => {
  if (!want || !loaded) return;
  emit('located');
  history.replaceState(null, '', `#job=${encodeURIComponent(props.id)}`);
  await addLocation();
}, { immediate: true });
watch(() => props.id, () => { tab.value = 'overview'; });
const tabs = computed<TabItem[]>(() => {
  const d = data.value;
  const n = (v: unknown[] | null | undefined) => (v && v.length ? String(v.length) : undefined);
  const openTasks = d?.job.tasks.filter((t) => t.status === 'open' || t.status === 'in_progress');
  return [
    { key: 'overview', label: 'Overview' },
    { key: 'tasks', label: 'Tasks', count: openTasks?.length ? `${openTasks.length} open` : undefined },
    { key: 'notes', label: 'Notes' },
    { key: 'files', label: 'Photos & forms', count: n([...(d?.attachments ?? []), ...(d?.forms ?? [])]) },
    { key: 'usage', label: 'Time & materials', count: n(d?.usage) },
    { key: 'links', label: 'Related', count: n([...(d?.children ?? []), ...(d?.parent ? [d.parent] : [])]) },
    { key: 'history', label: 'History' },
  ];
});

const can = computed(() => (data.value ? abilities(me, data.value.job) : null));
/** One plain line when this person can look but not change: whose job it is, or that they are read-only. */
const accessNote = computed(() => {
  if (!data.value || !can.value || closed.value) return '';
  if (me.role === 'read_only') return 'You have read-only access. You can view this job but not change it.';
  if (!can.value.ownJob) {
    const owner = departmentName(data.value.job.stage.department) || cap(humanize(data.value.job.stage.department));
    return `Owned by ${owner}. You can view it and add notes, but not change it.`;
  }
  return '';
});
const schema = computed(() => (data.value?.jt?.customFieldSchema ?? {}) as JsonSchema);
const typeName = computed(() => data.value?.jt?.name ?? cap(humanize(data.value?.job.jobType)));
const closed = computed(() => !!data.value && !['open', 'active'].includes(data.value.job.stage.category));

// Print takes a fresh copy of the job, its tasks and its notes, so the paper shows the job as it is right now.
const printNotes = ref<PrintNote[]>([]);
const printedAt = ref(new Date().toISOString());
const printing = ref(false);
async function loadNotes(id: string): Promise<PrintNote[]> {
  const all: PrintNote[] = [];
  let after: string | null = null;
  for (let i = 0; i < 20; i++) {
    const res: { data: { items: unknown[]; nextAfter: string | null } } = await api.get('/jobs/{id}/comments', { path: { id }, query: after ? { after } : {} });
    const page: { items: unknown[]; nextAfter: string | null } = res.data;
    all.push(...(page.items as PrintNote[]));
    after = page.nextAfter ?? null;
    if (!after) break;
  }
  return all;
}
async function print() {
  printing.value = true;
  try {
    await load(false);
    printNotes.value = await loadNotes(props.id);
  } catch (err) {
    toast(`Printing what is on screen: ${describeError(err)}`, 'warn');
  } finally { printing.value = false; }
  printedAt.value = new Date().toISOString();
  await nextTick();
  window.print();
}

async function copyLink() {
  const url = `${location.origin}/workorders/#job=${encodeURIComponent(props.id)}`;
  try {
    await navigator.clipboard.writeText(url);
    toast('Link copied');
  } catch {
    toast(`Copy this link: ${url}`, 'warn');
  }
}
</script>

<template>
  <main class="job-view page" aria-live="polite">
    <p v-if="!data && !failure" class="loading pad">Loading job…</p>
    <div v-else-if="failure" class="pad">
      <p><a href="#" @click.prevent="emit('back')">← All work orders</a></p>
      <h2>{{ failure.notFound ? 'Job not found' : 'Could not load this job' }}</h2>
      <p class="muted">{{ failure.text }}</p>
    </div>
    <template v-else-if="data && can">
      <header class="job-head">
        <div class="crumbs">
          <a href="#" @click.prevent="emit('back')">← All work orders</a>
          <div class="job-head-actions">
            <span v-if="printing" class="muted small" role="status">Preparing the work order…</span>
            <MoreMenu label="More actions for this job">
              <button type="button" role="menuitem" :disabled="printing" @click="print">Print work order</button>
              <button type="button" role="menuitem" @click="copyLink">Copy link</button>
              <a role="menuitem" :href="`/board/?job=${encodeURIComponent(data.job.id)}`">Open on the dispatch board</a>
            </MoreMenu>
          </div>
        </div>
        <div class="job-head-main">
          <div class="job-head-text">
            <p class="job-number">{{ data.job.number }} · {{ typeName }}</p>
            <h2 class="job-title">{{ data.job.title }}</h2>
            <div class="chips">
              <span class="chip stage" :class="`cat-${data.job.stage.category}`">{{ data.job.stage.name }}{{ departmentName(data.job.stage.department) ? ` · ${departmentName(data.job.stage.department)}` : '' }}</span>
              <PriorityChip :priority="data.job.priority" />
              <SlaChip :job="data.job" />
              <span v-if="data.job.onHold" class="chip hold">On hold: {{ data.job.openHoldTypes.map(humanize).join(', ') }}</span>
              <span v-if="closed" class="chip">{{ cap(data.job.stage.category) }} {{ data.job.closedAt ? relTime(data.job.closedAt) : '' }}</span>
            </div>
            <p v-if="accessNote" class="access-note">{{ accessNote }}</p>
          </div>
        </div>
      </header>

      <div class="job-grid">
        <StepsSection class="job-steps" :job="data.job" :can="can" :schema="schema" @changed="reload" @add-location="addLocation" />
        <div class="job-main">
          <TabBar v-model="tab" :tabs="tabs" label="Job sections" />
          <template v-if="tab === 'overview'">
            <JobSection ref="siteSection" :job="data.job" :can="can" @changed="reload" />
            <DetailsSection :job="data.job" :jt="data.jt" :can="can" @changed="reload" />
          </template>
          <TasksSection v-else-if="tab === 'tasks'" :job="data.job" :can="can" @changed="reload" />
          <EvidenceSection v-else-if="tab === 'files'" :job-id="data.job.id" :job-type="data.job.jobType" :attachments="data.attachments" :forms="data.forms" :can="can" :closed="data.job.stage.category === 'cancelled'" @changed="reload" />
          <UsageSection v-else-if="tab === 'usage'" :job-id="data.job.id" :usage="data.usage" :can="can" :closed="data.job.stage.category === 'cancelled'" @changed="reload" />
          <section v-else-if="tab === 'notes'" class="card-section notes-section" aria-label="Notes"><NotesThread :job-id="data.job.id" :me="me" /></section>
          <template v-else-if="tab === 'links'">
            <RelatedSection :job="data.job" :parent="data.parent" :children="data.children" :can="can" @changed="reload" />
            <DependenciesSection :job="data.job" :can="can" />
            <RefsSection :job="data.job" :can="can" @changed="reload" />
          </template>
          <HistorySection v-else-if="tab === 'history'" :events="data.history" />
        </div>
        <aside class="job-side">
          <BookingsSection :job-id="data.job.id" :assignments="data.assignments" :can="can" @changed="reload" />
          <HoldsSection :job="data.job" :can="can" @changed="reload" />
        </aside>
      </div>
      <WorkOrderPrint :job="data.job" :jt="data.jt" :assignments="data.assignments" :notes="printNotes" :printed-at="printedAt" />
    </template>
  </main>
</template>

<style>
main.job-view .access-note { margin: var(--space-2) 0 0; color: var(--ink-2); }
/* Small controls on the job page: at least 32px tall with a mouse, 44px on touch screens. */
main.job-view .crumbs > a, main.job-view .card-section summary, main.job-view .card-section p.small > a,
main.job-view button.small, main.job-view button.link-button {
  min-height: 32px; display: inline-flex; align-items: center;
}
main.job-view .card-section summary { display: list-item; line-height: 32px; }
@media (pointer: coarse) {
  main.job-view .crumbs > a, main.job-view .card-section p.small > a, main.job-view button.small, main.job-view button.link-button { min-height: var(--tap-min); }
  main.job-view .card-section summary { line-height: var(--tap-min); }
}
</style>
