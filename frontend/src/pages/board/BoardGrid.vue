<script setup lang="ts">
// The crew schedule: one row per crew, one column per day. Cards drop between cells to move a booking.
import { computed, ref } from 'vue';
import { cap, humanize } from '@/shared/format';
import { deptLabel } from './labels';
import { addDays, sameDay, ymd, type CardJob, type CrewRow, type ScheduleItem } from './util';
import JobCard from './JobCard.vue';

const props = defineProps<{ weekStart: Date; crews: CrewRow[]; items: ScheduleItem[]; q: string; selectedJobId: string | null; canWrite: boolean; mayChange: (job: CardJob) => boolean }>();
const emit = defineEmits<{ open: [jobId: string]; drop: [e: DragEvent, crewId: string, day: Date]; route: [crew: CrewRow, day: Date]; move: [item: ScheduleItem] }>();

const days = computed(() => Array.from({ length: 7 }, (_, i) => addDays(props.weekStart, i)));
const today = new Date();
const dropKey = ref('');
/** Cells take drops only from people who can move bookings. */
function onOver(e: DragEvent, key: string) {
  if (!props.canWrite) return;
  e.preventDefault();
  dropKey.value = key;
}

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
/** Bookings per crew and day, worked out once per change rather than once per cell per render. */
const byCell = computed(() => {
  const m = new Map<string, ScheduleItem[]>();
  for (const i of props.items) {
    if (!matches(i.job)) continue;
    const k = `${i.crewId}-${ymd(new Date(i.windowStart))}`;
    if (!m.has(k)) m.set(k, []);
    m.get(k)!.push(i);
  }
  for (const list of m.values()) list.sort((a, b) => a.windowStart.localeCompare(b.windowStart));
  return m;
});
const itemsFor = (crewId: string, d: Date): ScheduleItem[] => byCell.value.get(`${crewId}-${ymd(d)}`) ?? [];
const weekCount = (crewId: string) => days.value.reduce((n, d) => n + itemsFor(crewId, d).length, 0);
const isWeekend = (d: Date) => d.getDay() === 0 || d.getDay() === 6;
const dayName = (d: Date) => d.toLocaleDateString([], { weekday: 'short' });
</script>

<template>
  <div id="board" class="board" style="grid-template-columns: 180px repeat(7, minmax(128px, 1fr))">
    <div class="head corner">Crew</div>
    <div v-for="d in days" :key="ymd(d)" class="head" :class="{ today: sameDay(d, today), weekend: isWeekend(d) }" :aria-current="sameDay(d, today) ? 'date' : undefined">
      <span class="dow">{{ dayName(d) }}</span> <span class="dom">{{ d.getDate() }}</span>
      <span v-if="sameDay(d, today)" class="today-tag">Today</span>
    </div>
    <div v-if="!crews.length" class="empty-board" style="grid-column: 1 / -1">
      <span>No active crews yet. <a href="/people/#crews">Add crews in People</a>, then book jobs onto their days here.</span>
    </div>
    <template v-for="crew in crews" :key="crew.id">
      <div class="crew">
        <span class="crew-name">{{ crew.name }}</span>
        <small>
          {{ crew.department ? deptLabel(crew.department) : 'Any department' }}
          <template v-if="crew.orgId !== utilityOrgId"> · <span class="badge">Contractor</span></template>
        </small>
        <small>{{ crew.members.length }} {{ crew.members.length === 1 ? 'person' : 'people' }} · {{ weekCount(crew.id) || 'no' }} booking{{ weekCount(crew.id) === 1 ? '' : 's' }}</small>
      </div>
      <div
        v-for="d in days" :key="`${crew.id}-${ymd(d)}`" class="cell"
        :class="{ weekend: isWeekend(d), today: sameDay(d, today), drop: dropKey === `${crew.id}-${ymd(d)}` }"
        :data-crew-id="crew.id" :data-date="ymd(d)"
        @dragover="onOver($event, `${crew.id}-${ymd(d)}`)" @dragleave="dropKey = ''" @drop.prevent="dropKey = ''; emit('drop', $event, crew.id, d)"
      >
        <ul v-if="itemsFor(crew.id, d).length" class="cell-cards">
          <JobCard v-for="i in itemsFor(crew.id, d)" :key="i.id" :job="i.job" :assignment="i" :selected="selectedJobId === i.job.id" :can-write="mayChange(i.job)" @open="emit('open', $event)" @move="emit('move', $event)" />
        </ul>
        <button
          v-if="canWrite && itemsFor(crew.id, d).filter((i) => i.status === 'scheduled').length >= 2" type="button" class="route-btn"
          :aria-label="`Plan route for ${crew.name}, ${d.toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' })}`"
          title="Suggest an order for this day that cuts travel" @click="emit('route', crew, d)"
        >Plan route…</button>
      </div>
    </template>
  </div>
</template>
