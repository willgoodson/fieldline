<script setup lang="ts">
import { computed } from 'vue';
import { cap, fmtWindow, humanize } from '@/shared/format';
import { crewName } from '@/shared/reference';
import CardSection from '../CardSection.vue';
import type { Assignment } from '../util';

const props = defineProps<{ jobId: string; assignments: Assignment[] }>();
const LIVE = ['scheduled', 'en_route', 'on_site'];
const sorted = computed(() => [...props.assignments].sort((a, b) => (Number(LIVE.includes(b.status)) - Number(LIVE.includes(a.status))) || a.windowStart.localeCompare(b.windowStart)));
</script>

<template>
  <CardSection title="Crew bookings">
    <ul v-if="sorted.length" class="plain">
      <li v-for="a in sorted" :key="a.id" :class="{ muted: a.status === 'cancelled' }">
        <strong>{{ crewName(a.crewId) }}</strong>{{ ' ' }}
        <span class="chip" :class="`status-${a.status}`">{{ cap(humanize(a.status)) }}</span>
        <span class="small block">{{ fmtWindow(a.windowStart, a.windowEnd) }}</span>
        <span v-if="a.notes" class="muted small block">{{ a.notes }}</span>
      </li>
    </ul>
    <p v-else class="muted">Not booked yet.</p>
    <p class="small"><a :href="`/board/?job=${encodeURIComponent(jobId)}`">{{ sorted.length ? 'See it on the dispatch board' : 'Book a crew on the dispatch board' }}</a></p>
  </CardSection>
</template>
