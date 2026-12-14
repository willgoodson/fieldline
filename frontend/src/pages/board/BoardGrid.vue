<script setup lang="ts">
// The crew schedule: one row per crew, one column per day. Cards drop between cells to move a booking.
import { computed, ref } from 'vue';
import { addDays, fmtDay, sameDay, ymd, type CrewRow, type ScheduleItem } from './util';
import JobCard from './JobCard.vue';

const props = defineProps<{ weekStart: Date; crews: CrewRow[]; items: ScheduleItem[]; q: string; selectedJobId: string | null }>();
const emit = defineEmits<{ open: [jobId: string]; drop: [e: DragEvent, crewId: string, day: Date]; route: [crew: CrewRow, day: Date] }>();

const days = computed(() => Array.from({ length: 7 }, (_, i) => addDays(props.weekStart, i)));
const today = new Date();
const dropKey = ref('');

// The internal org is whichever org most crews belong to; contractor crews get a badge.
const utilityOrgId = computed(() => {
  const counts: Record<string, number> = {};
  for (const c of props.crews) counts[c.orgId] = (counts[c.orgId] ?? 0) + 1;
  return Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0];
});

function matches(job: { number: string; title: string }): boolean {
  if (!props.q) return true;
  const q = props.q.toLowerCase();
  return job.number.toLowerCase().includes(q) || job.title.toLowerCase().includes(q);
}
function itemsFor(crewId: string, d: Date): ScheduleItem[] {
  return props.items
    .filter((i) => i.crewId === crewId && sameDay(new Date(i.windowStart), d) && matches(i.job))
    .sort((a, b) => a.windowStart.localeCompare(b.windowStart));
}
const isWeekend = (d: Date) => d.getDay() === 0 || d.getDay() === 6;
</script>

<template>
  <div id="board" class="board" style="grid-template-columns: 200px repeat(7, minmax(120px, 1fr))">
    <div class="head">Crew</div>
    <div v-for="d in days" :key="ymd(d)" class="head" :class="{ today: sameDay(d, today) }">{{ fmtDay(d) }}</div>
    <div v-if="!crews.length" class="empty-board" style="grid-column: 1 / -1"><span>No active crews yet. <a href="/people/#crews">Add crews in People</a>.</span></div>
    <template v-for="crew in crews" :key="crew.id">
      <div class="crew">
        {{ crew.name }}
        <span v-if="crew.orgId !== utilityOrgId" class="badge">contractor</span>
        <small>{{ [crew.department ?? 'any dept', `${crew.members.length} member${crew.members.length === 1 ? '' : 's'}`].join(' · ') }}</small>
      </div>
      <div
        v-for="d in days" :key="`${crew.id}-${ymd(d)}`" class="cell" :class="{ weekend: isWeekend(d), drop: dropKey === `${crew.id}-${ymd(d)}` }"
        :data-crew-id="crew.id" :data-date="ymd(d)"
        @dragover.prevent="dropKey = `${crew.id}-${ymd(d)}`" @dragleave="dropKey = ''" @drop.prevent="dropKey = ''; emit('drop', $event, crew.id, d)"
      >
        <JobCard v-for="i in itemsFor(crew.id, d)" :key="i.id" :job="i.job" :assignment="i" :selected="selectedJobId === i.job.id" @open="emit('open', $event)" />
        <button
          v-if="itemsFor(crew.id, d).filter((i) => i.status === 'scheduled').length >= 2" type="button" class="route-btn"
          title="Suggest an order for this day that cuts travel" @click="emit('route', crew, d)"
        >Plan route…</button>
      </div>
    </template>
  </div>
</template>
