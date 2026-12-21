<script setup lang="ts">
// Move a booking without dragging: pick the crew, the day and the start. The booking keeps its length.
import { computed, nextTick, ref, watch } from 'vue';
import { cap, humanize } from '@/shared/format';
import AppDialog from '@/shared/components/AppDialog.vue';
import { fieldAttrs, useErrors, type Errors } from '@/shared/formErrors';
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
const form = ref<HTMLFormElement | null>(null);
const { errors, set: setErrors, focusFirst } = useErrors();
const attrs = (name: string) => fieldAttrs(errors, 'move', name);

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
  setErrors({});
});

function check(): Errors {
  const out: Errors = {};
  if (!crewId.value) out.crewId = 'Choose a crew.';
  if (!date.value) out.date = 'Pick a date.';
  if (!/^\d{1,2}:\d{2}$/.test(start.value)) out.start = 'Enter a start time, like 08:00.';
  // Nothing to save: say so next to the fields that would change it, rather than greying the button.
  if (!Object.keys(out).length && unchanged.value) out.crewId = 'Pick a different crew, day or start time to move this booking.';
  return out;
}

// Fixing a field clears its message at once.
watch([crewId, date, start], () => {
  if (!Object.keys(errors).length) return;
  const now = check();
  setErrors(Object.fromEntries(Object.entries(now).filter(([k]) => k in errors)));
});

async function submit() {
  const b = props.booking;
  if (!b) return;
  setErrors(check());
  if (Object.keys(errors).length || !when.value) { await nextTick(); focusFirst(form.value); return; }
  busy.value = true;
  error.value = (await props.save(b, crewId.value, when.value)) ?? '';
  busy.value = false;
}
</script>

<template>
  <AppDialog id="move-dialog" :open="open" title="Move booking" @close="emit('close')">
    <form id="move-form" ref="form" novalidate @submit.prevent="submit">
      <p v-if="booking" class="book-job"><strong>{{ booking.job.title }}</strong> <span class="muted">{{ booking.job.number }}</span></p>
      <label>Crew
        <select v-model="crewId" v-bind="attrs('crewId')" required>
          <optgroup v-if="suggested.length" :label="`${cap(humanize(dept))} crews`"><option v-for="c in suggested" :key="c.id" :value="c.id">{{ c.name }}</option></optgroup>
          <optgroup v-if="suggested.length" label="Other crews"><option v-for="c in others" :key="c.id" :value="c.id">{{ c.name }}</option></optgroup>
          <template v-else><option v-for="c in crews" :key="c.id" :value="c.id">{{ c.name }}</option></template>
        </select>
        <span v-if="errors.crewId" id="move-crewId-err" class="field-error">{{ errors.crewId }}</span>
      </label>
      <div class="form-row">
        <label>Date <input v-model="date" v-bind="attrs('date')" type="date" required><span v-if="errors.date" id="move-date-err" class="field-error">{{ errors.date }}</span></label>
        <label>Start <input v-model="start" v-bind="attrs('start')" type="time" required><span v-if="errors.start" id="move-start-err" class="field-error">{{ errors.start }}</span></label>
      </div>
      <p class="day-note" :class="{ clash }" aria-live="polite">
        Keeps its length ({{ lengthText }}).
        <template v-if="clash">Overlaps a booking this crew already has. You can still move it.</template> {{ dayText }}
      </p>
      <p class="error" role="alert">{{ error }}</p>
      <menu>
        <button type="button" @click="emit('close')">Cancel</button>
        <button id="move-submit" type="submit" class="primary" :disabled="busy">{{ busy ? 'Moving…' : 'Move booking' }}</button>
      </menu>
    </form>
  </AppDialog>
</template>
