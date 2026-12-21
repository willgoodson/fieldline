<script setup lang="ts">
// The board: toolbar, the queue of jobs that need a crew, the week's crew schedule, a map and the job drawer.
// Everything changes through the public API; the board reloads after each change and follows the change feed.
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue';
import { api, ifMatch } from '@/shared/api';
import { ownsDepartment, useCan, useMe } from '@/shared/app';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';
import BoardGrid from './BoardGrid.vue';
import BoardMap from './BoardMap.vue';
import BookDialog from './BookDialog.vue';
import JobCard from './JobCard.vue';
import JobDrawer from './JobDrawer.vue';
import MoveDialog, { type MoveTarget } from './MoveDialog.vue';
import { loadLabels } from './labels';
import NewJobDialog from './NewJobDialog.vue';
import { confirmOrgMove } from './orgMove';
import ReviewDialog from './ReviewDialog.vue';
import RouteDialog from './RouteDialog.vue';
import { addDays, byUrgency, fmtDay, fmtTime, pref, REVIEWERS, savePref, slaInfo, startOfWeek, stageDept, type CardJob, type CrewRow, type FullJob, type QueueJob, type ScheduleItem, type UsageEntry } from './util';

const me = useMe();
// Creating, booking and moving all need jobs:write; without it the board is for looking only.
const can = useCan();
const canWrite = can('jobs:write');
/** A department lead books and moves only jobs that are with one of their departments. */
const mayChange = (job: CardJob) => canWrite && ownsDepartment(me, stageDept(job));
const canReview = REVIEWERS.includes(me.role);

const weekStart = ref(startOfWeek(new Date()));
const dept = ref('');
const q = ref('');
// The queue opens most-urgent first; "Newest first" is the API's order. Kept per browser.
const sort = ref<'urgent' | 'newest'>(pref('sort', 'urgent') === 'newest' ? 'newest' : 'urgent');
// Schedule or map: one at a time, so each gets the whole space. Kept per browser.
const view = ref<'schedule' | 'map'>(pref('view', 'schedule') === 'map' ? 'map' : 'schedule');
function setView(v: 'schedule' | 'map') { view.value = v; savePref('view', v); }
function setSort(e: Event) { sort.value = (e.target as HTMLSelectElement).value as 'urgent' | 'newest'; savePref('sort', sort.value); }
const searchBox = ref<HTMLInputElement | null>(null);
const departments = ref<{ key: string; name: string }[]>([]);
const crews = shallowRef<CrewRow[]>([]);
const items = shallowRef<ScheduleItem[]>([]);
const queue = shallowRef<QueueJob[]>([]);
const queueMore = ref(false);
/** False until the first load answers, so the queue says "Loading…" rather than "All caught up". */
const loaded = ref(false);
const review = shallowRef<UsageEntry[]>([]);
const selectedJobId = ref<string | null>(new URLSearchParams(location.search).get('job'));
const drawer = ref<InstanceType<typeof JobDrawer> | null>(null);

const rangeLabel = computed(() => {
  const a = weekStart.value, b = addDays(a, 6);
  const md = (d: Date) => d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  return a.getMonth() === b.getMonth() ? `${md(a)} – ${b.getDate()}, ${b.getFullYear()}` : `${md(a)} – ${md(b)}, ${b.getFullYear()}`;
});
const isThisWeek = computed(() => weekStart.value.getTime() === startOfWeek(new Date()).getTime());
const sorted = computed(() => (sort.value === 'urgent' ? [...queue.value].sort(byUrgency) : queue.value));
/** Jobs a crew can take now, and the ones waiting on a hold (folded away under the list). */
const ready = computed(() => sorted.value.filter((j) => !j.onHold));
const held = computed(() => sorted.value.filter((j) => j.onHold));
const overdue = computed(() => queue.value.filter((j) => (slaInfo(j)?.mins ?? 1) < 0).length);
const showHeld = ref(pref('showHeld', '0') === '1');
function toggleHeld(e: Event) { showHeld.value = (e.target as HTMLDetailsElement).open; savePref('showHeld', showHeld.value ? '1' : '0'); }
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
  loaded.value = true;
}
const loadError = ref('');
const reload = () => load().then(() => { loadError.value = ''; }).catch((err) => {
  // Before the first load the queue says why it is empty; after that the board keeps what it has and a toast says why.
  if (!loaded.value) loadError.value = describeError(err); else toast(describeError(err), 'err');
});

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
/** Where focus was when the drawer opened (the card), so closing it puts focus back there. */
let opener: HTMLElement | null = null;
function openDrawer(id: string) {
  selectedJobId.value = id;
  setJobParam(id);
}
/** Opened from a card (click or Enter): focus moves to the drawer's heading, so a keyboard or screen-reader user lands in it. */
async function openFromCard(id: string) {
  const active = document.activeElement as HTMLElement | null;
  opener = active?.closest?.('.card') ?? (document.querySelector(`.card[data-job-id="${id}"]`) as HTMLElement | null);
  openDrawer(id);
  await nextTick();
  drawer.value?.focusHeading();
}
function closeDrawer() {
  const id = selectedJobId.value;
  selectedJobId.value = null;
  setJobParam(null);
  // Back to the card that opened it (or the job's card, if the board re-rendered meanwhile).
  const back = opener?.isConnected ? opener : (id ? document.querySelector<HTMLElement>(`.card[data-job-id="${id}"]`) : null);
  opener = null;
  back?.focus({ preventScroll: false });
}
function onKey(e: KeyboardEvent) {
  if (e.key === 'Escape' && selectedJobId.value && !document.querySelector('dialog[open]')) closeDrawer();
  // "/" jumps to search from anywhere that isn't a text field.
  const t = e.target as HTMLElement;
  if (e.key === '/' && !e.metaKey && !e.ctrlKey && !t.closest('input, textarea, select, [contenteditable]') && !document.querySelector('dialog[open]')) {
    e.preventDefault();
    searchBox.value?.focus();
  }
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

/** The last move, so it can be undone from the bar under the board. */
type LastMove = { id: string; jobId: string; number: string; text: string; version: number; back: { crewId: string; windowStart: string; windowEnd: string }; reassignOrg: boolean };
const lastMove = shallowRef<LastMove | null>(null);
let undoTimer: ReturnType<typeof setTimeout> | undefined;
function offerUndo(m: LastMove | null) {
  clearTimeout(undoTimer);
  lastMove.value = m;
  if (m) undoTimer = setTimeout(() => { lastMove.value = null; }, 15_000);
}
/**
 * A booking can land outside the week on show (late in the day it rolls to the next morning). Move the board to the week
 * that holds it and outline its card for a moment, so it does not seem to vanish. A plain outline, no motion.
 */
let flashTimer: ReturnType<typeof setTimeout> | undefined;
function followBooking(jobId: string, start: Date): boolean {
  if (start >= weekStart.value && start < addDays(weekStart.value, 7)) return false;
  weekStart.value = startOfWeek(start);
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => {
    void nextTick(() => {
      const el = document.querySelector<HTMLElement>(`.board .card.booking[data-job-id="${jobId}"]`);
      if (!el) return;
      el.classList.add('flash');
      flashTimer = setTimeout(() => el.classList.remove('flash'), 2500);
    });
  }, 400);
  return true;
}
const crewLabel = (id: string) => crews.value.find((c) => c.id === id)?.name ?? 'another crew';

/**
 * Moves a booking to a crew and start, keeping its length. Asks before moving the job to another company.
 * Resolves to an error message (null when moved, or when the person said no to the company move).
 */
async function moveBooking(item: { id: string; crewId: string; windowStart: string; windowEnd: string; version: number; job: { id: string; number: string } }, crewId: string, newStart: Date): Promise<string | null> {
  const start = new Date(item.windowStart), end = new Date(item.windowEnd);
  const newEnd = new Date(newStart.getTime() + (end.getTime() - start.getTime()));
  const body = { windowStart: newStart.toISOString(), windowEnd: newEnd.toISOString(), ...(crewId !== item.crewId ? { crewId } : {}) };
  if (body.windowStart === start.toISOString() && !body.crewId) return null;
  let reassignOrg = false;
  try {
    const send = () => api.patch('/assignments/{id}', { path: { id: item.id }, body: { ...body, ...(reassignOrg ? { reassignOrg: true } : {}) }, headers: ifMatch(item.version) });
    let res;
    try {
      res = await send();
    } catch (err) {
      if ((err as { body?: { code?: string } }).body?.code !== 'org_mismatch') throw err;
      if (!(await confirmOrgMove(item.job, crewId, crews.value))) return null;
      reassignOrg = true;
      res = await send();
    }
    const text = `Moved ${item.job.number} to ${crewLabel(crewId)}, ${fmtDay(newStart)} ${fmtTime(newStart)}`;
    offerUndo({ id: item.id, jobId: item.job.id, number: item.job.number, text, version: res.data.assignment.version, back: { crewId: item.crewId, windowStart: item.windowStart, windowEnd: item.windowEnd }, reassignOrg });
    warnConflicts(res.data.conflicts);
    followBooking(item.job.id, newStart);
    return null;
  } catch (err) {
    const { status } = err as { status?: number };
    return status === 412 ? 'Someone else changed that booking. The board now shows the latest.' : `Could not move ${item.job.number}: ${describeError(err)}`;
  } finally {
    await reload();
    if (selectedJobId.value) void drawer.value?.reload();
  }
}

async function undoMove() {
  const m = lastMove.value;
  if (!m) return;
  offerUndo(null);
  try {
    await api.patch('/assignments/{id}', { path: { id: m.id }, body: { ...m.back, ...(m.reassignOrg ? { reassignOrg: true } : {}) }, headers: ifMatch(m.version) });
    toast(`Moved ${m.number} back`);
    followBooking(m.jobId, new Date(m.back.windowStart));
  } catch (err) {
    toast((err as { status?: number }).status === 412 ? `${m.number} changed since the move, so it was not undone.` : `Could not undo: ${describeError(err)}`, 'err');
  }
  await reload();
  if (selectedJobId.value) void drawer.value?.reload();
}

const moving = shallowRef<MoveTarget & { version: number } | null>(null);
const moveOpen = ref(false);
function openMove(b: MoveTarget & { version: number }) {
  moving.value = b;
  moveOpen.value = true;
}
/** From a booking card on the board. */
function moveFromCard(item: ScheduleItem) {
  openMove({ id: item.id, crewId: item.crewId, windowStart: item.windowStart, windowEnd: item.windowEnd, version: item.version, job: { ...item.job, department: stageDept(item.job) } });
}
async function saveMove(b: MoveTarget, crewId: string, start: Date): Promise<string | null> {
  const err = await moveBooking(b as MoveTarget & { version: number }, crewId, start);
  if (!err) moveOpen.value = false;
  return err;
}

async function onDrop(e: DragEvent, crewId: string, day: Date) {
  if (!canWrite) return;
  let payload: { kind: string; id?: string; jobId?: string };
  try { payload = JSON.parse(e.dataTransfer?.getData('application/json') ?? ''); } catch { return; }
  if (payload.kind === 'job') {
    const job = queue.value.find((j) => j.id === payload.jobId);
    if (job && mayChange(job)) openBooking(job, crewId, day);
    return;
  }
  if (payload.kind !== 'assignment') return;
  const item = items.value.find((i) => i.id === payload.id);
  if (!item || !mayChange(item.job)) return;
  const start = new Date(item.windowStart);
  const err = await moveBooking(item, crewId, new Date(day.getFullYear(), day.getMonth(), day.getDate(), start.getHours(), start.getMinutes()));
  if (err) toast(err, 'err');
}

// ---------------------------------------------------------------------------
// Dialogs
// ---------------------------------------------------------------------------

const book = ref<{ job: CardJob | FullJob; crewId?: string; day: Date } | null>(null);
const bookOpen = ref(false);
function openBooking(job: CardJob | FullJob, crewId: string | undefined, day: Date) {
  book.value = { job, crewId, day };
  bookOpen.value = true;
}
async function booked(job: { id: string; number: string }, start: Date, conflicts: { jobNumber: string }[] | undefined) {
  bookOpen.value = false;
  toast(`Booked ${job.number}`);
  warnConflicts(conflicts);
  followBooking(job.id, start);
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
/** Enter in search: open the job when exactly one card matches (or the job number matches exactly). */
async function onSearchEnter(e: Event) {
  const value = (e.target as HTMLInputElement).value.trim().toLowerCase();
  if (!value) return;
  clearTimeout(searchTimer);
  q.value = value;
  await reload();
  const hits = [...queue.value, ...items.value.filter((i) => `${i.job.number} ${i.job.title}`.toLowerCase().includes(value)).map((i) => i.job)];
  const unique = [...new Map(hits.map((j) => [j.id, j])).values()];
  const pick = (list: { id: string; number: string }[]) =>
    list.find((j) => j.number.toLowerCase() === value || j.number.toLowerCase().endsWith(`-${value.padStart(6, '0')}`))
    ?? (list.length === 1 ? list[0] : undefined);
  let one = pick(unique);
  if (!one && !unique.length) {
    // Not on this week's board: look across every job (booked other weeks, finished, cancelled).
    try {
      const found = (await api.get('/jobs', { query: { q: value, limit: 5 } as never })).data.items;
      one = pick(found);
      if (!one) toast(found.length ? 'Several jobs match. Type more of the number or title.' : `No job matches “${value}”`, 'warn');
    } catch (err) { toast(describeError(err), 'err'); }
  }
  if (one) openDrawer(one.id);
}
function clearSearch() {
  if (searchBox.value) searchBox.value.value = '';
  clearTimeout(searchTimer);
  q.value = '';
  void reload();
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
  void loadLabels();
  document.addEventListener('keydown', onKey);
  void refreshReviewCount();
  try {
    departments.value = (await api.get('/departments')).data.items;
  } catch { /* optional */ }
  await reload();
  void watchChanges();
});
onBeforeUnmount(() => { alive = false; clearTimeout(searchTimer); clearTimeout(undoTimer); clearTimeout(flashTimer); document.removeEventListener('keydown', onKey); });
</script>

<template>
  <div class="board-toolbar" role="toolbar" aria-label="Schedule controls">
    <div class="nav week-nav">
      <button id="prev" type="button" class="icon" aria-label="Previous week" title="Previous week" @click="shiftWeek(-7)">‹</button>
      <button id="today" type="button" :disabled="isThisWeek" @click="today">Today</button>
      <button id="next" type="button" class="icon" aria-label="Next week" title="Next week" @click="shiftWeek(7)">›</button>
      <h2 id="range-label" class="range-label" aria-live="polite">{{ rangeLabel }}</h2>
    </div>
    <div class="search-wrap">
      <input
        id="search" ref="searchBox" type="search" placeholder="Find a job (# or title)" aria-label="Find a job by number or title"
        aria-keyshortcuts="/" title="Press / to search. Enter opens the job." @input="onSearch" @keydown.enter.prevent="onSearchEnter" @keydown.esc="clearSearch"
      >
    </div>
    <label class="inline dept">
      <span class="visually-hidden">Department</span>
      <select id="dept" v-model="dept" aria-label="Department" @change="reload">
        <option value="">All departments</option><option v-for="d in departments" :key="d.key" :value="d.key">{{ d.name }}</option>
      </select>
    </label>
    <span class="spacer" />
    <div class="mode-toggle view-toggle" role="group" aria-label="View">
      <button id="view-schedule" type="button" :aria-pressed="view === 'schedule'" @click="setView('schedule')">Schedule</button>
      <button id="view-map" type="button" :aria-pressed="view === 'map'" @click="setView('map')">Map</button>
    </div>
    <button v-if="canReview && review.length" id="review-link" type="button" class="quiet" @click="reviewOpen = true">
      T&amp;M to review <span id="review-count" class="count-badge">{{ reviewCount }}</span>
    </button>
    <button v-if="canWrite" id="new-job" class="primary" type="button" @click="newJobOpen = true">Create job…</button>
  </div>

  <main class="layout" :class="`view-${view}`">
    <aside class="queue" aria-labelledby="queue-title">
      <h2 id="queue-title">Needs scheduling <span id="queue-count" class="count">{{ queue.length }}{{ queueMore ? '+' : '' }}</span></h2>
      <div class="queue-head">
        <p class="queue-summary muted" aria-live="polite">
          <template v-if="queue.length">
            <span v-if="overdue" class="bad">{{ overdue }} overdue</span><template v-if="overdue && held.length"> · </template>
            <span v-if="held.length">{{ held.length }} on hold</span>
            <template v-if="!overdue && !held.length">None overdue</template>
          </template>
        </p>
        <label class="sort">
          <span class="visually-hidden">Sort</span>
          <select id="queue-sort" :value="sort" aria-label="Sort the queue" @change="setSort">
            <option value="urgent">Most urgent first</option>
            <option value="newest">Newest first</option>
          </select>
        </label>
      </div>
      <ul id="queue" class="cards">
        <JobCard v-for="j in ready" :key="j.id" :job="j" :selected="selectedJobId === j.id" :can-write="mayChange(j)" @open="openFromCard" @book="openBooking($event, undefined, new Date())" />
        <li v-if="!loaded && loadError" class="error small" role="alert">Couldn't load the board: {{ loadError }} <button class="small" type="button" @click="refresh">Try again</button></li>
        <li v-else-if="!loaded" class="loading muted small">Loading…</li>
        <li v-else-if="!queue.length" class="empty-queue">
          <strong>{{ q ? 'No matches' : 'All caught up' }}</strong>
          <span class="muted">{{ q ? 'No job waiting for a crew matches your search.' : 'Every open job has a crew booked.' }}</span>
        </li>
        <li v-else-if="!ready.length" class="muted small">Every waiting job is on hold.</li>
      </ul>
      <details v-if="held.length" class="held" :open="showHeld" @toggle="toggleHeld">
        <summary>On hold <span class="count">{{ held.length }}</span></summary>
        <ul class="cards">
          <JobCard v-for="j in held" :key="j.id" :job="j" :selected="selectedJobId === j.id" :can-write="mayChange(j)" @open="openFromCard" @book="openBooking($event, undefined, new Date())" />
        </ul>
      </details>
      <p v-if="queueMore" class="muted small">Showing the first {{ queue.length }}. Search to narrow the list.</p>
    </aside>

    <section v-show="view === 'schedule'" class="board-wrap" aria-label="Crew schedule">
      <BoardGrid :week-start="weekStart" :crews="crews" :items="items" :q="q" :selected-job-id="selectedJobId" :can-write="canWrite" :may-change="mayChange" @open="openFromCard" @drop="onDrop" @route="openRoute" @move="moveFromCard" />
    </section>

    <BoardMap :queue="queue" :items="items" :q="q" :selected-job-id="selectedJobId" :active="view === 'map'" @open="openDrawer" />
  </main>

  <JobDrawer v-if="selectedJobId" ref="drawer" :job-id="selectedJobId" :crews="crews" @close="closeDrawer" @changed="drawerChanged" @book="openBooking($event, undefined, new Date())" @move="openMove" />

  <BookDialog :open="bookOpen" :job="book?.job ?? null" :crews="crews" :items="items" :crew-id="book?.crewId" :day="book?.day ?? new Date()" @close="bookOpen = false" @booked="booked" />
  <MoveDialog :open="moveOpen" :booking="moving" :crews="crews" :items="items" :save="saveMove" @close="moveOpen = false" />
  <div class="undo-live" role="status" aria-live="polite">
    <div v-if="lastMove" class="undo-bar">
      <span>{{ lastMove.text }}</span>
      <button id="undo-move" type="button" @click="undoMove">Undo</button>
      <button type="button" class="quiet icon" aria-label="Dismiss" title="Dismiss" @click="offerUndo(null)">✕</button>
    </div>
  </div>
  <RouteDialog :open="routeOpen" :crew="route?.crew ?? null" :day="route?.day ?? new Date()" @close="routeOpen = false" @applied="routeOpen = false; reload()" />
  <NewJobDialog :open="newJobOpen" :queue="queue" :items="items" @close="newJobOpen = false" @created="created" />
  <ReviewDialog :open="reviewOpen" :rows="review" :crews="crews" @close="reviewOpen = false" @open="openFromReview" @reviewed="refreshReviewCount" />
</template>
