<script setup lang="ts">
// The board: toolbar, the queue of jobs that need a crew, the week's crew schedule, a map and the job drawer.
// Everything changes through the public API; the board reloads after each change and follows the change feed.
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue';
import { api, ifMatch } from '@/shared/api';
import { useMe } from '@/shared/app';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';
import BoardGrid from './BoardGrid.vue';
import BoardMap from './BoardMap.vue';
import BookDialog from './BookDialog.vue';
import JobCard from './JobCard.vue';
import JobDrawer from './JobDrawer.vue';
import NewJobDialog from './NewJobDialog.vue';
import { confirmOrgMove } from './orgMove';
import ReviewDialog from './ReviewDialog.vue';
import RouteDialog from './RouteDialog.vue';
import { addDays, byUrgency, fmtDay, REVIEWERS, startOfWeek, type CardJob, type CrewRow, type FullJob, type QueueJob, type ScheduleItem, type UsageEntry } from './util';

const me = useMe();
const canCreate = me.scopes.includes('jobs:write');
const canReview = REVIEWERS.includes(me.role);

const weekStart = ref(startOfWeek(new Date()));
const dept = ref('');
const q = ref('');
const urgent = ref(false);
const departments = ref<{ key: string; name: string }[]>([]);
const crews = shallowRef<CrewRow[]>([]);
const items = shallowRef<ScheduleItem[]>([]);
const queue = shallowRef<QueueJob[]>([]);
const queueMore = ref(false);
const review = shallowRef<UsageEntry[]>([]);
const selectedJobId = ref<string | null>(new URLSearchParams(location.search).get('job'));
const drawer = ref<InstanceType<typeof JobDrawer> | null>(null);

const rangeLabel = computed(() => `${fmtDay(weekStart.value)} – ${fmtDay(addDays(weekStart.value, 6))}`);
const queueShown = computed(() => (urgent.value ? [...queue.value].sort(byUrgency) : queue.value));
const reviewCount = computed(() => (review.value.length >= 1000 ? '999+' : String(review.value.length)));

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------

async function load() {
  const from = weekStart.value;
  const department = dept.value || undefined;
  const [c, s, j] = await Promise.all([
    api.get('/crews', { query: { active: true, department } }),
    api.get('/schedule', { query: { from: from.toISOString(), to: addDays(from, 7).toISOString(), department } }),
    api.get('/jobs', { query: { hasAssignment: false, category: 'open,active', limit: 200, q: q.value || undefined, department } as never }),
  ]);
  crews.value = c.data.items;
  items.value = s.data.items as unknown as ScheduleItem[];
  queue.value = j.data.items as QueueJob[];
  queueMore.value = Boolean(j.data.nextCursor) || j.data.items.length >= 200;
}
const reload = () => load().catch((err) => toast(describeError(err), 'err'));

async function refreshReviewCount() {
  if (!canReview) return;
  try {
    review.value = (await api.get('/usage', { query: { status: 'submitted', limit: 1000 } })).data.items;
  } catch { /* the badge is a convenience */ }
}

function refresh() {
  void reload();
  void refreshReviewCount();
}
defineExpose({ refresh });

// ---------------------------------------------------------------------------
// Drawer
// ---------------------------------------------------------------------------

function setJobParam(id: string | null) {
  const url = new URL(location.href);
  if (id) url.searchParams.set('job', id); else url.searchParams.delete('job');
  history.replaceState(null, '', url);
}
function openDrawer(id: string) {
  selectedJobId.value = id;
  setJobParam(id);
}
function closeDrawer() {
  selectedJobId.value = null;
  setJobParam(null);
}
function onKey(e: KeyboardEvent) {
  if (e.key === 'Escape' && selectedJobId.value && !document.querySelector('dialog[open]')) closeDrawer();
}
/** The drawer changed something: reload the board (the drawer reloads itself), and the T&M count. */
function drawerChanged() {
  void reload();
  void refreshReviewCount();
}

// ---------------------------------------------------------------------------
// Moving bookings (drag and drop)
// ---------------------------------------------------------------------------

const warnConflicts = (conflicts: { jobNumber: string }[] | undefined) => {
  if (conflicts?.length) toast(`Heads-up: crew is double-booked with ${conflicts.map((c) => c.jobNumber).join(', ')}`, 'warn');
};

async function onDrop(e: DragEvent, crewId: string, day: Date) {
  let payload: { kind: string; id?: string; jobId?: string };
  try { payload = JSON.parse(e.dataTransfer?.getData('application/json') ?? ''); } catch { return; }
  if (payload.kind === 'job') {
    const job = queue.value.find((j) => j.id === payload.jobId);
    if (job) openBooking(job, crewId, day);
    return;
  }
  if (payload.kind !== 'assignment') return;
  const item = items.value.find((i) => i.id === payload.id);
  if (!item) return;
  const start = new Date(item.windowStart);
  const end = new Date(item.windowEnd);
  const newStart = new Date(day.getFullYear(), day.getMonth(), day.getDate(), start.getHours(), start.getMinutes());
  const newEnd = new Date(newStart.getTime() + (end.getTime() - start.getTime()));
  const body = { windowStart: newStart.toISOString(), windowEnd: newEnd.toISOString(), ...(crewId !== item.crewId ? { crewId } : {}) };
  if (body.windowStart === item.windowStart && !body.crewId) return;
  try {
    const send = (reassignOrg?: boolean) => api.patch('/assignments/{id}', { path: { id: item.id }, body: { ...body, ...(reassignOrg ? { reassignOrg: true } : {}) }, headers: ifMatch(item.version) });
    let res;
    try {
      res = await send();
    } catch (err) {
      if ((err as { body?: { code?: string } }).body?.code !== 'org_mismatch' || !(await confirmOrgMove(item.job, crewId, crews.value))) throw err;
      res = await send(true);
    }
    toast(`Moved ${item.job.number}`);
    warnConflicts(res.data.conflicts);
  } catch (err) {
    const { status, body: problem } = err as { status?: number; body?: { code?: string } };
    if (status === 412) toast('Someone else changed that booking. Reloaded the board.', 'warn');
    else if (problem?.code !== 'org_mismatch') toast(`Could not move ${item.job.number}: ${describeError(err)}`, 'err');
  }
  await reload();
}

// ---------------------------------------------------------------------------
// Dialogs
// ---------------------------------------------------------------------------

const book = ref<{ job: CardJob | FullJob; crewId?: string; day: Date } | null>(null);
const bookOpen = ref(false);
function openBooking(job: CardJob | FullJob, crewId: string | undefined, day: Date) {
  book.value = { job, crewId: crewId ?? crews.value[0]?.id, day };
  bookOpen.value = true;
}
async function booked(job: { id: string; number: string }, start: Date, conflicts: { jobNumber: string }[] | undefined) {
  bookOpen.value = false;
  toast(`Booked ${job.number}`);
  warnConflicts(conflicts);
  if (start < weekStart.value || start >= addDays(weekStart.value, 7)) weekStart.value = startOfWeek(start);
  await reload();
  if (selectedJobId.value === job.id) void drawer.value?.reload();
}

const route = ref<{ crew: CrewRow; day: Date } | null>(null);
const routeOpen = ref(false);
function openRoute(crew: CrewRow, day: Date) {
  route.value = { crew, day };
  routeOpen.value = true;
}

const newJobOpen = ref(false);
async function created(jobId: string) {
  newJobOpen.value = false;
  await reload();
  openDrawer(jobId);
}

const reviewOpen = ref(false);
function openFromReview(jobId: string) {
  reviewOpen.value = false;
  openDrawer(jobId);
}

// ---------------------------------------------------------------------------
// Week, department and search controls
// ---------------------------------------------------------------------------

function shiftWeek(days: number) { weekStart.value = addDays(weekStart.value, days); void reload(); }
function today() { weekStart.value = startOfWeek(new Date()); void reload(); }
let searchTimer: ReturnType<typeof setTimeout> | undefined;
function onSearch(e: Event) {
  const value = (e.target as HTMLInputElement).value.trim();
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { q.value = value; void reload(); }, 250);
}

// ---------------------------------------------------------------------------
// Live refresh via the change feed (falls back to polling without events:read)
// ---------------------------------------------------------------------------

let alive = true;
let cursor: number | null = null;
async function watchChanges() {
  const canFeed = me.scopes.includes('events:read');
  while (alive) {
    await new Promise((r) => setTimeout(r, canFeed ? 5000 : 60000));
    if (!alive || document.hidden) continue;
    try {
      if (!canFeed) { await load(); continue; }
      if (cursor === null) {
        cursor = Number((await api.get('/events/head')).data.sequence);
        continue;
      }
      const { data } = await api.get('/events', { query: { limit: 1000, types: 'job.*,assignment.*,hold.*,task.*,form.*,attachment.*,usage.*,crew.*', after: cursor } as never });
      if (data.events.length) {
        cursor = Number(data.nextCursor);
        await load();
        if (data.events.some((e) => e.type.startsWith('usage.'))) void refreshReviewCount();
        const id = selectedJobId.value;
        if (id && data.events.some((e) => e.subject === id || (e.data as { job?: { id?: string } } | null)?.job?.id === id)) void drawer.value?.reload();
      }
    } catch { /* transient; try again next tick */ }
  }
}

onMounted(async () => {
  document.addEventListener('keydown', onKey);
  void refreshReviewCount();
  try {
    departments.value = (await api.get('/departments')).data.items;
  } catch { /* optional */ }
  await reload();
  void watchChanges();
});
onBeforeUnmount(() => { alive = false; clearTimeout(searchTimer); document.removeEventListener('keydown', onKey); });
</script>

<template>
  <div class="board-toolbar" role="toolbar" aria-label="Schedule controls">
    <div class="nav">
      <button id="prev" type="button" aria-label="Previous week" @click="shiftWeek(-7)">‹</button>
      <button id="today" type="button" @click="today">Today</button>
      <button id="next" type="button" aria-label="Next week" @click="shiftWeek(7)">›</button>
      <span id="range-label" class="range-label">{{ rangeLabel }}</span>
    </div>
    <label class="inline">Department
      <select id="dept" v-model="dept" @change="reload"><option value="">All</option><option v-for="d in departments" :key="d.key" :value="d.key">{{ d.name }}</option></select>
    </label>
    <input id="search" type="search" placeholder="Search job # or title" aria-label="Search jobs" @input="onSearch">
    <span class="spacer" />
    <a v-if="canReview && review.length" id="review-link" class="btn" href="#" @click.prevent="reviewOpen = true">T&amp;M to review <span id="review-count" class="count-badge">{{ reviewCount }}</span></a>
    <button v-if="canCreate" id="new-job" class="primary" type="button" @click="newJobOpen = true">Create job…</button>
  </div>

  <main class="layout">
    <aside class="queue" aria-labelledby="queue-title">
      <h2 id="queue-title">Needs scheduling <span id="queue-count" class="count">({{ queue.length }}{{ queueMore ? '+' : '' }})</span></h2>
      <label class="inline sort"><input id="sort-urgent" v-model="urgent" type="checkbox"> Sort by urgency</label>
      <ul id="queue" class="cards">
        <JobCard v-for="j in queueShown" :key="j.id" :job="j" :selected="selectedJobId === j.id" @open="openDrawer" @book="openBooking($event, crews[0]?.id, new Date())" />
        <li v-if="!queue.length" class="empty">Nothing waiting for a crew.</li>
        <li v-if="queueMore" class="muted">Showing {{ queue.length }} of more. Narrow the search to see the rest.</li>
      </ul>
    </aside>

    <section class="board-wrap" aria-label="Crew schedule">
      <BoardGrid :week-start="weekStart" :crews="crews" :items="items" :q="q" :selected-job-id="selectedJobId" @open="openDrawer" @drop="onDrop" @route="openRoute" />
    </section>

    <BoardMap :queue="queue" :items="items" :q="q" :selected-job-id="selectedJobId" @open="openDrawer" />
  </main>

  <JobDrawer v-if="selectedJobId" ref="drawer" :job-id="selectedJobId" :crews="crews" @close="closeDrawer" @changed="drawerChanged" @book="openBooking($event, crews[0]?.id, new Date())" />

  <BookDialog :open="bookOpen" :job="book?.job ?? null" :crews="crews" :crew-id="book?.crewId" :day="book?.day ?? new Date()" @close="bookOpen = false" @booked="booked" />
  <RouteDialog :open="routeOpen" :crew="route?.crew ?? null" :day="route?.day ?? new Date()" @close="routeOpen = false" @applied="routeOpen = false; reload()" />
  <NewJobDialog :open="newJobOpen" :queue="queue" :items="items" @close="newJobOpen = false" @created="created" />
  <ReviewDialog :open="reviewOpen" :rows="review" :crews="crews" @close="reviewOpen = false" @open="openFromReview" @reviewed="refreshReviewCount" />
</template>
