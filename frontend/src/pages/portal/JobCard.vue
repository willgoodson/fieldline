<script setup lang="ts">
// One job in a list. A plain row by default: tap it to open the job, where the Now card has the next step.
// `hero` is the "Next stop" card on Today: bigger, with the next booking button and Directions on it.
import { computed } from 'vue';
import { humanize } from '@/shared/format';
import { setBookingStatus } from './actions';
import { BOOKING_FLOW } from './flow';
import { openJob, state } from './store';
import type { Booking, WorkJob } from './types';
import { addressText, directionsUrl, slaHint, stageName } from './util';

const props = defineProps<{
  job: WorkJob; booking?: Booking | null; window?: string; sub?: string | null;
  /** The stop's number on today's route (matches the map pins). */
  n?: number;
  hero?: boolean;
  /** Show the job's workflow stage (lists that are not bookings). */
  showStage?: boolean;
}>();
const full = computed(() => state.jobs.find((j) => j.id === props.job.id) ?? props.job);
const flow = computed(() => (props.booking ? BOOKING_FLOW[props.booking.status] : undefined));
// Only a clock that is close or past is worth a line on a card; the job page shows the rest.
const sla = computed(() => { const s = slaHint(full.value); return s && s.cls !== 'sla' ? s : null; });
const href = computed(() => directionsUrl(props.job));
const where = computed(() => addressText(props.job.address) || humanize(props.job.jobType));
const STATUS: Record<string, string> = { en_route: 'On my way', on_site: 'Checked in', completed: 'Done', cancelled: 'Cancelled' };
const status = computed(() => {
  const b = props.booking;
  if (!b) return null;
  const word = STATUS[b.status];
  if (b.queued) return `${word ?? humanize(b.status)} · waiting for signal`;
  return word ?? null;
});
const chipClass = computed(() => ({ en_route: 'en-route', on_site: 'live', completed: 'ok' } as Record<string, string>)[props.booking?.status ?? ''] ?? '');
const done = computed(() => props.booking?.status === 'completed' || props.booking?.status === 'cancelled');
const meta = computed(() => [props.job.number, props.showStage ? stageName(full.value) : null, props.sub].filter(Boolean).join(' · '));
</script>

<template>
  <li class="field-card" :class="[`prio-${job.priority}`, { 'is-done': done, hero }]">
    <button type="button" class="card-main" :aria-current="job.id === state.selectedJobId ? 'true' : 'false'" @click="openJob(job.id)">
      <span v-if="n" class="stop-no" :class="{ done }" aria-hidden="true">{{ done ? '✓' : n }}</span>
      <span class="card-body">
        <span v-if="n" class="visually-hidden">Stop {{ n }}{{ hero ? ', next' : '' }}: </span>
        <span v-if="hero" class="card-eyebrow">Next stop</span>
        <span class="card-time">
          <span>{{ window ?? job.number }}</span>
          <span v-if="status" class="chip" :class="chipClass">{{ status }}</span>
        </span>
        <span class="card-title">{{ job.title }}</span>
        <span class="card-meta">{{ where }}</span>
        <span v-if="meta && meta !== window" class="card-meta faint">{{ meta }}</span>
        <span v-if="job.priority === 'emergency' || job.priority === 'high' || job.onHold || sla" class="card-flags">
          <span v-if="job.priority === 'emergency'" class="flag flag-bad">Emergency</span>
          <span v-else-if="job.priority === 'high'" class="flag flag-warn">High priority</span>
          <span v-if="job.onHold" class="flag flag-warn">On hold</span>
          <span v-if="sla" class="flag" :class="sla.cls.includes('over') ? 'flag-bad' : 'flag-warn'">{{ sla.text }}</span>
        </span>
      </span>
    </button>
    <!-- On a wide screen the open job sits beside the list with its own Next step button, so this one steps back then. -->
    <div v-if="hero" class="card-actions">
      <button v-if="booking && flow" type="button" class="big" :class="{ primary: !state.selectedJobId }" @click="setBookingStatus(booking, flow.to, job.id)">{{ flow.label }}</button>
      <button v-else type="button" class="big" :class="{ primary: !state.selectedJobId }" @click="openJob(job.id)">Open job</button>
      <a v-if="href" id="next-stop" class="btn big" :href="href" target="_blank" rel="noopener">Directions</a>
    </div>
  </li>
</template>
