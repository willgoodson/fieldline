<script setup lang="ts">
// The lists on the left: Today (with its map and "Navigate to next stop"), Upcoming, Open jobs and T&M.
import { computed, ref } from 'vue';
import MoreMenu from '@/shared/components/MoreMenu.vue';
import CalendarLinkDialog from '@/shared/components/CalendarLinkDialog.vue';
import { humanize } from '@/shared/format';
import * as offline from './offline';
import JobCard from './JobCard.vue';
import TodayMap from './TodayMap.vue';
import { loadUsageList, openJob, refresh, refreshing, state, todayStops, todaysBookings, updatedText, upcomingBookings } from './store';
import type { Booking } from './types';
import { fmtTime, stageGroup } from './util';

const tab = ref<'today' | 'upcoming' | 'jobs' | 'usage'>('today');
const calendar = ref(false);
const TABS = [['today', 'Today'], ['upcoming', 'Upcoming'], ['jobs', 'Open jobs'], ['usage', 'T&M']] as const;

// T&M entries saved with no signal are not in the server's list yet: show them first, marked as waiting.
const queuedUsage = computed(() => {
  void offline.syncState.version;
  return offline.pending().filter((c) => c.type === 'recordUsage').map((c) => {
    const p = (c.payload ?? {}) as { code?: string; quantity?: number; workDate?: string; worker?: string | null };
    const code = state.codes.find((x) => x.code === p.code);
    return { id: c.id, code: p.code ?? '', quantity: p.quantity ?? 0, unit: code?.unit ?? '', workDate: p.workDate ?? '', worker: p.worker ?? '', jobId: c.jobId ?? '', jobNumber: c.jobNumber ?? state.jobs.find((j) => j.id === c.jobId)?.number ?? '' };
  });
});

const mine = computed(() => todaysBookings());
const openCount = computed(() => mine.value.filter((b) => b.status !== 'completed' && b.status !== 'cancelled').length);
const stops = computed(() => todayStops(mine.value));
const stopNo = computed(() => new Map(stops.value.map((s) => [s.booking.id, s.n])));
const next = computed(() => stops.value.find((s) => s.next));
// Today in three parts: the next stop (big, with its button), the rest still to do, and what is done.
const later = computed(() => mine.value.filter((b) => b !== next.value?.booking && b.status !== 'completed' && b.status !== 'cancelled'));
const finished = computed(() => mine.value.filter((b) => b.status === 'completed' || b.status === 'cancelled'));
const manyCrews = computed(() => state.myCrews.length > 1);
const todayHeading = computed(() => new Date().toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' }));
// A technician or contractor on no crew has nothing booked, and the fix is with their admin.
const noCrew = computed(() => ['technician', 'contractor'].includes(state.me?.role ?? '') && !state.myCrews.length);
const todaySummary = computed(() => {
  if (noCrew.value) return 'You are not on a crew yet, so nothing can be booked to you. Ask your admin to add you to a crew.';
  if (!mine.value.length) return '';
  const left = openCount.value;
  return [left ? `${left} of ${mine.value.length} stop${mine.value.length === 1 ? '' : 's'} left` : 'All stops done', state.crewNote].filter(Boolean).join(' · ');
});

const bookingWindow = (b: Booking, withDay: boolean) =>
  `${withDay ? `${new Date(b.windowStart).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })} · ` : ''}${fmtTime(b.windowStart)}–${fmtTime(b.windowEnd)}`;
/** The crew, when I am on more than one (otherwise it is always the same name). */
const bookingSub = (b: Booking) => (manyCrews.value ? b.crew.name : null);

/** Upcoming bookings with a day heading where the day changes. */
const upcoming = computed(() => {
  const items: ({ day: string } | { booking: Booking })[] = [];
  let lastDay = '';
  for (const b of upcomingBookings()) {
    const day = new Date(b.windowStart).toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' });
    if (day !== lastDay) items.push({ day });
    lastDay = day;
    items.push({ booking: b });
  }
  return items;
});

const shown = computed(() => {
  const q = state.filter.toLowerCase();
  return state.openJobs.filter((j) => (!q || j.number.toLowerCase().includes(q) || j.title.toLowerCase().includes(q)) && (!state.stageFilter || stageGroup(j) === state.stageFilter));
});
const jobsCount = computed(() => (shown.value.length === state.openJobs.length ? `(${state.openJobs.length})` : `(${shown.value.length} of ${state.openJobs.length})`));
</script>

<template>
  <aside class="side">
    <div class="refresh-row">
      <span id="updated" class="muted small" :class="{ stale: state.stale }">{{ updatedText() }}</span>
      <button id="refresh" type="button" class="quiet" :disabled="refreshing" :aria-busy="refreshing" @click="refresh()">{{ refreshing ? 'Refreshing…' : 'Refresh' }}</button>
      <MoreMenu v-if="state.me && state.me.role !== 'service'" label="More actions">
        <button id="calendar-subscribe" type="button" role="menuitem" @click="calendar = true">Subscribe to calendar</button>
      </MoreMenu>
    </div>
    <CalendarLinkDialog v-if="calendar && state.me" scope="person" :scope-id="state.me.clientId" :name="state.me.name" self @close="calendar = false" />
    <div class="tabs" role="tablist">
      <button v-for="[key, label] in TABS" :key="key" type="button" role="tab" :data-tab="key" :aria-selected="tab === key" @click="tab = key">
        {{ label }}
        <span v-if="key === 'today'" id="today-count" class="count">{{ mine.length ? `(${openCount})` : '' }}</span>
        <span v-if="key === 'jobs'" id="jobs-count" class="count">{{ jobsCount }}</span>
        <span v-if="key === 'usage'" id="rejected-count" class="badge-bad" :hidden="state.rejectedCount === 0">{{ state.rejectedCount }}</span>
      </button>
    </div>

    <section v-show="tab === 'today'" data-panel="today" class="today">
      <header class="today-head">
        <h2>{{ todayHeading }}</h2>
        <p v-if="todaySummary" id="today-note" class="muted">{{ todaySummary }}</p>
      </header>
      <ul id="today" class="list-cards">
        <JobCard v-if="next" :key="next.booking.id" :job="next.job" :booking="next.booking" :window="bookingWindow(next.booking, false)" :sub="bookingSub(next.booking)" :n="next.n" hero />
        <li v-if="later.length && next" class="day">Later today</li>
        <JobCard v-for="b in later" :key="b.id" :job="b.job" :booking="b" :window="bookingWindow(b, false)" :sub="bookingSub(b)" :n="stopNo.get(b.id)" />
        <li v-if="finished.length" class="day">Done</li>
        <JobCard v-for="b in finished" :key="b.id" :job="b.job" :booking="b" :window="bookingWindow(b, false)" :sub="bookingSub(b)" :n="stopNo.get(b.id)" />
        <li v-if="!mine.length && !noCrew" class="empty">Nothing booked for today. Check Upcoming or Open jobs.</li>
      </ul>
      <TodayMap v-show="stops.length" :stops="stops" />
    </section>

    <section v-show="tab === 'upcoming'" data-panel="upcoming">
      <ul id="upcoming" class="list-cards">
        <template v-for="(it, i) in upcoming" :key="i">
          <li v-if="'day' in it" class="day">{{ it.day }}</li>
          <JobCard v-else :job="it.booking.job" :booking="it.booking" :window="bookingWindow(it.booking, false)" :sub="bookingSub(it.booking)" />
        </template>
        <li v-if="!upcoming.length" class="empty">Nothing booked in the next 7 days.</li>
      </ul>
    </section>

    <section v-show="tab === 'jobs'" data-panel="jobs">
      <p class="muted small">Open jobs for your crew or company that are not booked.</p>
      <div class="list-tools">
        <input id="job-search" v-model.trim="state.filter" type="search" placeholder="Filter by job # or title" aria-label="Filter jobs">
        <select id="stage-filter" v-model="state.stageFilter" aria-label="Filter by stage">
          <option value="">All stages</option>
          <option value="not_started">Not started</option>
          <option value="in_progress">In progress</option>
          <option value="review">Waiting on review</option>
        </select>
      </div>
      <ul id="jobs" class="list-cards">
        <JobCard v-for="j in shown" :key="j.id" :job="j" :window="j.number" show-stage />
        <li v-if="!shown.length" class="muted">{{ state.openJobs.length ? 'No jobs match this filter.' : 'No other open jobs for your crew or company.' }}</li>
      </ul>
    </section>

    <section v-show="tab === 'usage'" data-panel="usage">
      <label class="inline">Show
        <select id="usage-filter" v-model="state.usageStatus" @change="loadUsageList()">
          <option value="submitted,rejected">Needs attention or waiting</option>
          <option value="rejected">Rejected (fix these)</option>
          <option value="approved">Approved (will be paid)</option>
          <option value="submitted,approved,rejected">Everything</option>
        </select>
      </label>
      <ul id="usage-list" class="list-cards">
        <li v-for="u in queuedUsage" :key="u.id" class="queued-usage">
          <button type="button" @click="u.jobId && openJob(u.jobId)">
            <span class="top"><span>{{ u.code }} · {{ u.quantity }} {{ u.unit }}</span><span class="cm-badge pending">Waiting for signal</span></span>
            <span class="sub">{{ u.jobNumber }} · {{ u.workDate }}{{ u.worker ? ` · ${u.worker}` : '' }}</span>
          </button>
        </li>
        <li v-for="u in state.usage" :key="u.id">
          <button type="button" @click="openJob(u.jobId, { usageId: u.id })">
            <span class="top"><span>{{ u.code }} · {{ u.quantity }} {{ u.unit }}</span><span :class="`status-${u.status}`">{{ u.status }}</span></span>
            <span class="sub">{{ u.jobNumber }} · {{ u.workDate }}{{ u.worker ? ` · ${u.worker}` : '' }}</span>
            <span v-if="u.status === 'rejected'" class="sub status-rejected">Reviewer: {{ u.reviewNote }}</span>
          </button>
        </li>
        <li v-if="!state.usage.length && !queuedUsage.length" class="empty">No time and materials entries yet.</li>
      </ul>
    </section>
  </aside>
</template>
