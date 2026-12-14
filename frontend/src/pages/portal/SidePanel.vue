<script setup lang="ts">
// The lists on the left: Today (with its map and "Navigate to next stop"), Upcoming, Open jobs and T&M.
import { computed, ref } from 'vue';
import { humanize } from '@/shared/format';
import JobCard from './JobCard.vue';
import TodayMap from './TodayMap.vue';
import { loadUsageList, openJob, refresh, refreshing, state, todayStops, todaysBookings, updatedText, upcomingBookings } from './store';
import type { Booking } from './types';
import { directionsUrl, fmtTime, stageGroup } from './util';

const tab = ref<'today' | 'upcoming' | 'jobs' | 'usage'>('today');
const TABS = [['today', 'Today'], ['upcoming', 'Upcoming'], ['jobs', 'Open jobs'], ['usage', 'T&M']] as const;

const mine = computed(() => todaysBookings());
const openCount = computed(() => mine.value.filter((b) => b.status !== 'completed').length);
const stops = computed(() => todayStops(mine.value));
const next = computed(() => stops.value.find((s) => s.next));
const nextHref = computed(() => (next.value ? directionsUrl(next.value.job) : null));
const todayNote = computed(() => new Date().toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' })
  + (state.me?.role === 'technician' && !state.myCrews.length ? ' · You are not on a crew yet, so nothing is booked to you.' : ''));

const bookingWindow = (b: Booking, withDay: boolean) =>
  `${withDay ? `${new Date(b.windowStart).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })} · ` : ''}${fmtTime(b.windowStart)}–${fmtTime(b.windowEnd)}`;
const bookingSub = (b: Booking, stop: string | null) => [stop, b.crew.name, b.queued ? `${humanize(b.status)} (waiting for signal)` : humanize(b.status)].filter(Boolean).join(' · ');
/** "Stop 2 of 4": a booking's place in its crew's day. */
function stopLabel(b: Booking): string | null {
  const crewDay = mine.value.filter((x) => x.crewId === b.crewId);
  return crewDay.length > 1 ? `Stop ${crewDay.indexOf(b) + 1} of ${crewDay.length}` : null;
}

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
      <button id="refresh" type="button" class="small" :disabled="refreshing" @click="refresh()">Refresh</button>
      <span id="updated" class="muted small" :class="{ stale: state.stale }">{{ updatedText() }}</span>
    </div>
    <div class="tabs" role="tablist">
      <button v-for="[key, label] in TABS" :key="key" type="button" role="tab" :data-tab="key" :aria-selected="tab === key" @click="tab = key">
        {{ label }}
        <span v-if="key === 'today'" id="today-count" class="count">{{ mine.length ? `(${openCount})` : '' }}</span>
        <span v-if="key === 'jobs'" id="jobs-count" class="count">{{ jobsCount }}</span>
        <span v-if="key === 'usage'" id="rejected-count" class="badge-bad" :hidden="state.rejectedCount === 0">{{ state.rejectedCount }}</span>
      </button>
    </div>

    <section v-show="tab === 'today'" data-panel="today">
      <p id="today-note" class="muted small">{{ todayNote }}</p>
      <TodayMap v-show="stops.length" :stops="stops" />
      <a v-if="nextHref && next" id="next-stop" class="btn big primary next-stop" :href="nextHref" target="_blank" rel="noopener">Navigate to next stop ({{ next.n }}. {{ next.job.number }})</a>
      <ul id="today" class="list-cards">
        <JobCard v-for="b in mine" :key="b.id" :job="b.job" :booking="b" :window="bookingWindow(b, false)" :sub="bookingSub(b, stopLabel(b))" />
        <li v-if="!mine.length" class="empty">Nothing booked for today. Check Upcoming or Open jobs.</li>
      </ul>
    </section>

    <section v-show="tab === 'upcoming'" data-panel="upcoming">
      <ul id="upcoming" class="list-cards">
        <template v-for="(it, i) in upcoming" :key="i">
          <li v-if="'day' in it" class="day">{{ it.day }}</li>
          <JobCard v-else :job="it.booking.job" :booking="it.booking" :window="bookingWindow(it.booking, true)" :sub="bookingSub(it.booking, null)" />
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
        <JobCard v-for="j in shown" :key="j.id" :job="j" :window="j.number" />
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
        <li v-for="u in state.usage" :key="u.id">
          <button type="button" @click="openJob(u.jobId, { usageId: u.id })">
            <span class="top"><span>{{ u.code }} · {{ u.quantity }} {{ u.unit }}</span><span :class="`status-${u.status}`">{{ u.status }}</span></span>
            <span class="sub">{{ u.jobNumber }} · {{ u.workDate }}{{ u.worker ? ` · ${u.worker}` : '' }}</span>
            <span v-if="u.status === 'rejected'" class="sub status-rejected">Reviewer: {{ u.reviewNote }}</span>
          </button>
        </li>
        <li v-if="!state.usage.length" class="empty">No time and materials entries yet.</li>
      </ul>
    </section>
  </aside>
</template>
