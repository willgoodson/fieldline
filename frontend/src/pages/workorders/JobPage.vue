<script setup lang="ts">
// The full job page: everything about one job, and every change the signed-in person may make to it.
// It loads the job and what hangs off it, and reloads after any change (each section emits `changed`).
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import { api } from '@/shared/api';
import { useMe } from '@/shared/app';
import NotesThread from '@/shared/components/NotesThread.vue';
import type { Attachment, FormSubmission } from '@/shared/evidence';
import { cap, humanize, relTime } from '@/shared/format';
import type { JsonSchema } from '@/shared/fields';
import { describeError } from '@/shared/problem';
import { departmentName, jobTypeOf, loadReference, type JobType } from '@/shared/reference';
import { toast } from '@/shared/toast';
import PriorityChip from './PriorityChip.vue';
import BookingsSection from './sections/BookingsSection.vue';
import ContactSection from './sections/ContactSection.vue';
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
import WorkOrderPrint from './WorkOrderPrint.vue';

const props = defineProps<{ id: string }>();
const emit = defineEmits<{ back: [] }>();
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

const can = computed(() => (data.value ? abilities(me, data.value.job) : null));
const schema = computed(() => (data.value?.jt?.customFieldSchema ?? {}) as JsonSchema);
const typeName = computed(() => data.value?.jt?.name ?? cap(humanize(data.value?.job.jobType)));
const closed = computed(() => !!data.value && !['open', 'active'].includes(data.value.job.stage.category));

const print = () => window.print();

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
        <p class="crumbs"><a href="#" @click.prevent="emit('back')">← All work orders</a></p>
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
          </div>
          <div class="job-head-actions">
            <button type="button" @click="copyLink">Copy link</button>
            <button type="button" @click="print">Print work order</button>
            <a class="button-link" :href="`/board/?job=${encodeURIComponent(data.job.id)}`">Open on the board</a>
          </div>
        </div>
      </header>

      <div class="job-grid">
        <div class="job-main">
          <StepsSection :job="data.job" :can="can" :schema="schema" @changed="reload" />
          <section id="project-view" />
          <JobSection :job="data.job" :can="can" @changed="reload" />
          <DetailsSection :job="data.job" :jt="data.jt" :can="can" @changed="reload" />
          <TasksSection :job="data.job" :can="can" @changed="reload" />
          <EvidenceSection :job-id="data.job.id" :job-type="data.job.jobType" :attachments="data.attachments" :forms="data.forms" :can="can" :closed="data.job.stage.category === 'cancelled'" @changed="reload" />
          <UsageSection :job-id="data.job.id" :usage="data.usage" :can="can" :closed="data.job.stage.category === 'cancelled'" @changed="reload" />
          <section class="card-section notes-section" aria-label="Notes"><NotesThread :job-id="data.job.id" :me="me" /></section>
          <HistorySection :events="data.history" />
        </div>
        <aside class="job-side">
          <HoldsSection :job="data.job" :can="can" @changed="reload" />
          <BookingsSection :job-id="data.job.id" :assignments="data.assignments" :can="can" @changed="reload" />
          <ContactSection :contact="data.job.siteContact" />
          <RefsSection :job="data.job" :can="can" @changed="reload" />
          <RelatedSection :job="data.job" :parent="data.parent" :children="data.children" :can="can" @changed="reload" />
          <DependenciesSection :job="data.job" :can="can" />
        </aside>
      </div>
      <WorkOrderPrint :job="data.job" :jt="data.jt" :assignments="data.assignments" />
    </template>
  </main>
</template>
