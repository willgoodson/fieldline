<script setup lang="ts">
// Move a booking without dragging: pick the crew, the day and the start. The booking keeps its length.
import { computed, ref, watch } from 'vue';
import { cap, humanize } from '@/shared/format';
import AppDialog from '@/shared/components/AppDialog.vue';
import { fmtTime, sameDay, ymd, type CrewRow, type ScheduleItem } from './util';

export interface MoveTarget { id: string; crewId: string; windowStart: string; windowEnd: string; job: { id: string; number: string; title: string; department?: string | null } }
const props = defineProps<{
  open: boolean; booking: MoveTarget | null; crews: CrewRow[]; items: ScheduleItem[];
  /** Saves the move; resolves to an error message, or null once it is moved. */
  save: (b: MoveTarget, crewId: string, start: Date) => Promise<string | null>;
}>();
const emit = defineEmits<{ close: [] }>();

const crewId = ref('');
const date = ref('');
const start = ref('');
const error = ref('');
const busy = ref(false);

const mins = computed(() => (props.booking ? Math.round((Date.parse(props.booking.windowEnd) - Date.parse(props.booking.windowStart)) / 60_000) : 0));
const lengthText = computed(() => {
  const h = Math.floor(mins.value / 60), m = mins.value % 60;
  return [h ? `${h} h` : '', m ? `${m} min` : ''].filter(Boolean).join(' ') || '0 min';
});
const dept = computed(() => props.booking?.job.department ?? null);
const suggested = computed(() => props.crews.filter((c) => dept.value && c.department === dept.value));
const others = computed(() => props.crews.filter((c) => !suggested.value.includes(c)));

const when = computed(() => {
  if (!date.value || !start.value) return null;
  const [y, mo, d] = date.value.split('-').map(Number) as [number, number, number];
  const [h, mi] = start.value.split(':').map(Number) as [number, number];
  return new Date(y, mo - 1, d, h, mi);
});
/** What the picked crew already has that day, so a double booking is seen before it is made. */
const dayItems = computed(() => {
  const w = when.value;
  if (!w || !props.booking) return [];
  return props.items.filter((i) => i.crewId === crewId.value && i.id !== props.booking!.id && sameDay(new Date(i.windowStart), w))
    .sort((a, b) => a.windowStart.localeCompare(b.windowStart));
});
const clash = computed(() => {
  const w = when.value;
  if (!w) return false;
  const from = w.getTime(), to = from + mins.value * 60_000;
  return dayItems.value.some((i) => Date.parse(i.windowStart) < to && Date.parse(i.windowEnd) > from);
});
const dayText = computed(() => (dayItems.value.length
  ? `Already booked: ${dayItems.value.map((i) => `${fmtTime(new Date(i.windowStart))}–${fmtTime(new Date(i.windowEnd))}`).join(', ')}.`
  : 'Free all day.'));
const unchanged = computed(() => !!props.booking && crewId.value === props.booking.crewId && when.value?.toISOString() === new Date(props.booking.windowStart).toISOString());

watch(() => props.open, (open) => {
  const b = props.booking;
  if (!open || !b) return;
  const s = new Date(b.windowStart);
  crewId.value = b.crewId;
  date.value = ymd(s);
  start.value = `${String(s.getHours()).padStart(2, '0')}:${String(s.getMinutes()).padStart(2, '0')}`;
  error.value = '';
});

async function submit() {
  const b = props.booking;
  if (!b || !when.value || unchanged.value) return;
  busy.value = true;
  error.value = (await props.save(b, crewId.value, when.value)) ?? '';
  busy.value = false;
}
</script>

<template>
  <AppDialog id="move-dialog" :open="open" title="Move booking" @close="emit('close')">
    <form id="move-form" @submit.prevent="submit">
      <p v-if="booking" class="book-job"><strong>{{ booking.job.title }}</strong> <span class="muted">{{ booking.job.number }}</span></p>
      <label>Crew
        <select v-model="crewId" name="crewId" required>
          <optgroup v-if="suggested.length" :label="`${cap(humanize(dept))} crews`"><option v-for="c in suggested" :key="c.id" :value="c.id">{{ c.name }}</option></optgroup>
          <optgroup v-if="suggested.length" label="Other crews"><option v-for="c in others" :key="c.id" :value="c.id">{{ c.name }}</option></optgroup>
          <template v-else><option v-for="c in crews" :key="c.id" :value="c.id">{{ c.name }}</option></template>
        </select>
      </label>
      <div class="form-row">
        <label>Date <input v-model="date" name="date" type="date" required></label>
        <label>Start <input v-model="start" name="start" type="time" required></label>
      </div>
      <p class="day-note" :class="{ clash }" aria-live="polite">
        Keeps its length ({{ lengthText }}).
        <template v-if="clash">Overlaps a booking this crew already has. You can still move it.</template> {{ dayText }}
      </p>
      <p class="error" role="alert">{{ error }}</p>
      <menu>
        <button type="button" @click="emit('close')">Cancel</button>
        <button id="move-submit" type="submit" class="primary" :disabled="busy || unchanged">{{ busy ? 'Moving…' : 'Move booking' }}</button>
      </menu>
    </form>
  </AppDialog>
</template>
