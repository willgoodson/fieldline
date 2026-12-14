<script setup lang="ts">
// One job in a list: tap the body to open it; a big button for the next booking step; Directions.
import { computed } from 'vue';
import { humanize } from '@/shared/format';
import { setBookingStatus } from './actions';
import { BOOKING_FLOW } from './flow';
import { openJob, state } from './store';
import type { Booking, WorkJob } from './types';
import { addressText, directionsUrl, slaHint, stageName } from './util';

const props = defineProps<{ job: WorkJob; booking?: Booking | null; window?: string; sub?: string | null }>();
const full = computed(() => state.jobs.find((j) => j.id === props.job.id) ?? props.job);
const flow = computed(() => (props.booking ? BOOKING_FLOW[props.booking.status] : undefined));
const sla = computed(() => slaHint(full.value));
const href = computed(() => directionsUrl(props.job));
</script>

<template>
  <li class="field-card" :class="[`prio-${job.priority}`, { 'is-done': booking?.status === 'completed' }]">
    <button type="button" class="card-main" :aria-current="job.id === state.selectedJobId ? 'true' : 'false'" @click="openJob(job.id)">
      <span class="top"><span>{{ window ?? job.number }}</span><span class="muted">{{ stageName(full) }}</span></span>
      <span class="sub strong">{{ job.number }} · {{ job.title }}</span>
      <span class="sub">{{ [humanize(job.jobType), addressText(job.address)].filter(Boolean).join(' · ') }}</span>
      <span v-if="sub" class="sub">{{ sub }}</span>
      <span v-if="job.onHold" class="sla sla-soon">On hold</span>
      <span v-if="sla" :class="sla.cls">{{ sla.text }}</span>
    </button>
    <div class="card-actions">
      <button v-if="booking && flow" type="button" class="primary big" @click="setBookingStatus(booking, flow.to, job.id)">{{ flow.label }}</button>
      <span v-else-if="booking?.status === 'completed'" class="done-mark">Done ✓</span>
      <button v-else type="button" class="primary big" @click="openJob(job.id)">Open job</button>
      <a v-if="href" class="btn" :href="href" target="_blank" rel="noopener">Directions</a>
    </div>
  </li>
</template>
