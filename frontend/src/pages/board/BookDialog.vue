<script setup lang="ts">
// Book a crew for a job: crew, day, start and length. A crew from another company asks before the job moves over.
import { computed, nextTick, ref, watch } from 'vue';
import { cap, humanize } from '@/shared/format';
import { api } from '@/shared/api';
import AppDialog from '@/shared/components/AppDialog.vue';
import { fieldAttrs, useErrors, type Errors } from '@/shared/formErrors';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';
import { confirmOrgMove } from './orgMove';
import { addDays, fmtTime, sameDay, sensibleStart, stageDept, ymd, type CardJob, type CrewRow, type ScheduleItem } from './util';

type BookJob = { id: string; number: string; title: string; stage?: CardJob['stage'] };
const props = defineProps<{ open: boolean; job: BookJob | null; crews: CrewRow[]; items: ScheduleItem[]; crewId?: string; day: Date }>();
const emit = defineEmits<{ close: []; booked: [job: { id: string; number: string }, start: Date, conflicts: { jobNumber: string }[] | undefined] }>();

const crewId = ref('');
const date = ref('');
const start = ref('08:00');
const hours = ref('3');
const notes = ref('');
const error = ref('');
const busy = ref(false);
const form = ref<HTMLFormElement | null>(null);
const { errors, set: setErrors, focusFirst } = useErrors();
const attrs = (name: string) => fieldAttrs(errors, 'book', name);

/** Crews in the job's department come first, as suggestions; the rest follow. */
const dept = computed(() => (props.job?.stage ? stageDept(props.job as CardJob) : null));
const suggested = computed(() => props.crews.filter((c) => dept.value && c.department === dept.value));
const others = computed(() => props.crews.filter((c) => !suggested.value.includes(c)));

/** What the picked crew already has that day, so a double booking is seen before it is made. */
const dayItems = computed(() => {
  if (!date.value) return [];
  const [y, mo, d] = date.value.split('-').map(Number) as [number, number, number];
  const day = new Date(y, mo - 1, d);
  return props.items
    .filter((i) => i.crewId === crewId.value && sameDay(new Date(i.windowStart), day) && i.job.id !== props.job?.id)
    .sort((a, b) => a.windowStart.localeCompare(b.windowStart));
});
const dayText = computed(() => {
  const list = dayItems.value;
  if (!list.length) return 'Free all day.';
  return `Already booked: ${list.map((i) => `${fmtTime(new Date(i.windowStart))}–${fmtTime(new Date(i.windowEnd))}`).join(', ')}.`;
});
const clash = computed(() => {
  if (!date.value || !start.value) return false;
  const [y, mo, d] = date.value.split('-').map(Number) as [number, number, number];
  const [h, mi] = start.value.split(':').map(Number) as [number, number];
  const from = new Date(y, mo - 1, d, h, mi).getTime();
  const to = from + (Number(hours.value.replace(',', '.')) || 0) * 3_600_000;
  return dayItems.value.some((i) => new Date(i.windowStart).getTime() < to && new Date(i.windowEnd).getTime() > from);
});
const pickedDay = () => { const [y, mo, d] = date.value.split('-').map(Number) as [number, number, number]; return new Date(y, mo - 1, d); };
/** Start after the crew's last booking that day, and never in the past (8:00 on a free day). Null when the day is full. */
function freeStart(): string | null {
  const last = dayItems.value.at(-1);
  const end = last ? new Date(last.windowEnd) : null;
  return sensibleStart(pickedDay(), end ? end.getHours() * 60 + end.getMinutes() : undefined);
}
/** The day is full after their last booking: the next free slot from now (or 8:00) and let the overlap note speak. */
const firstFreeStart = () => freeStart() ?? sensibleStart(pickedDay()) ?? '08:00';

watch(() => props.open, (open) => {
  if (!open) return;
  // Only a crew in the job's department is picked for you; otherwise the dispatcher chooses.
  crewId.value = props.crewId ?? suggested.value[0]?.id ?? '';
  date.value = ymd(props.day);
  // Late in the day: suggest the next morning rather than a time that has already gone.
  if (sameDay(props.day, new Date()) && !freeStart()) date.value = ymd(addDays(props.day, 1));
  start.value = firstFreeStart();
  hours.value = '3';
  notes.value = '';
  error.value = '';
  setErrors({});
});
// Changing crew or day moves the start past what is already booked, unless it was changed by hand.
let startTouched = false;
watch(() => props.open, () => { startTouched = false; });
const touchStart = () => { startTouched = true; };
watch([crewId, date], () => { if (props.open && !startTouched) start.value = firstFreeStart(); });

/** What is wrong with the form, per field, in words that say how to fix it. */
function check(): Errors {
  const out: Errors = {};
  if (!crewId.value) out.crewId = 'Choose a crew.';
  if (!date.value) out.date = 'Pick a date.';
  if (!/^\d{1,2}:\d{2}$/.test(start.value)) out.start = 'Enter a start time, like 08:00.';
  const hrs = Number(hours.value.replace(',', '.'));
  if (!hours.value.trim()) out.hours = 'Enter how many hours.';
  else if (!Number.isFinite(hrs) || hrs <= 0 || hrs > 24) out.hours = 'Enter hours between 0.25 and 24, like 2 or 1.5.';
  else if (hrs < 0.25) out.hours = 'Enter at least 0.25 hours.';
  return out;
}

// Fixing a field clears its message at once.
watch([crewId, date, start, hours], () => {
  if (!Object.keys(errors).length) return;
  const now = check();
  setErrors(Object.fromEntries(Object.entries(now).filter(([k]) => k in errors)));
});

async function submit() {
  const job = props.job;
  if (!job) return;
  setErrors(check());
  if (Object.keys(errors).length) { await nextTick(); focusFirst(form.value); return; }
  const [y, mo, d] = date.value.split('-').map(Number) as [number, number, number];
  const [h, mi] = start.value.split(':').map(Number) as [number, number];
  const from = new Date(y, mo - 1, d, h, mi);
  const hrs = Number(hours.value.replace(',', '.'));
  const to = new Date(from.getTime() + hrs * 3_600_000);
  busy.value = true;
  try {
    const book = (reassignOrg?: boolean) => api.post('/jobs/{id}/assignments', {
      path: { id: job.id },
      body: {
        crewId: crewId.value, windowStart: from.toISOString(), windowEnd: to.toISOString(),
        estimatedMinutes: Math.round(hrs * 60), advance: true,
        ...(reassignOrg ? { reassignOrg: true } : {}),
      },
      headers: { 'idempotency-key': crypto.randomUUID() },
    });
    let data;
    try {
      ({ data } = await book());
    } catch (err) {
      if ((err as { body?: { code?: string } }).body?.code !== 'org_mismatch' || !(await confirmOrgMove(job, crewId.value, props.crews))) throw err;
      ({ data } = await book(true));
    }
    // The note joins the job's notes thread, where everyone (crew included) reads and replies to notes.
    const note = notes.value.trim();
    if (note) {
      const when = `${from.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })} ${start.value}`;
      const crew = props.crews.find((c) => c.id === crewId.value)?.name ?? 'crew';
      try {
        await api.post('/jobs/{id}/comments', { path: { id: job.id }, body: { body: `Booking (${crew}, ${when}): ${note}`, visibility: 'everyone', clientCommentId: crypto.randomUUID() } });
      } catch { toast('Booked, but the note was not saved. Add it in the job\'s notes.', 'warn'); }
    }
    emit('booked', job, from, data.conflicts);
  } catch (err) {
    error.value = (err as { body?: { code?: string } }).body?.code === 'org_mismatch'
      ? 'Not booked: the job stays with its current company. Pick one of their crews, or book again and move it.'
      : describeError(err);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <AppDialog id="book-dialog" :open="open" title="Book crew" @close="emit('close')">
    <form id="book-form" ref="form" novalidate @submit.prevent="submit">
      <p v-if="job" id="book-job" class="book-job"><strong>{{ job.title }}</strong> <span class="muted">{{ job.number }}</span></p>
      <p v-if="!crews.length" class="muted">There are no active crews yet. <a href="/people/#crews">Add crews in People</a>.</p>
      <label>Crew
        <select v-model="crewId" v-bind="attrs('crewId')" required>
          <option value="" disabled>Choose a crew</option>
          <optgroup v-if="suggested.length" :label="`${cap(humanize(dept))} crews`"><option v-for="c in suggested" :key="c.id" :value="c.id">{{ c.name }}</option></optgroup>
          <optgroup v-if="suggested.length" label="Other crews"><option v-for="c in others" :key="c.id" :value="c.id">{{ c.name }}</option></optgroup>
          <template v-else><option v-for="c in crews" :key="c.id" :value="c.id">{{ c.name }}</option></template>
        </select>
        <span v-if="errors.crewId" id="book-crewId-err" class="field-error">{{ errors.crewId }}</span>
      </label>
      <div class="form-row">
        <label>Date <input v-model="date" v-bind="attrs('date')" type="date" required><span v-if="errors.date" id="book-date-err" class="field-error">{{ errors.date }}</span></label>
        <label>Start <input v-model="start" v-bind="attrs('start')" type="time" required @input="touchStart"><span v-if="errors.start" id="book-start-err" class="field-error">{{ errors.start }}</span></label>
        <label>Hours <input v-model="hours" v-bind="attrs('hours')" type="text" inputmode="decimal" required><span v-if="errors.hours" id="book-hours-err" class="field-error">{{ errors.hours }}</span></label>
      </div>
      <p id="book-day" class="day-note" :class="{ clash }" aria-live="polite">{{ clash ? 'Overlaps a booking this crew already has. You can still book it.' : dayText }}<template v-if="clash"> {{ dayText }}</template></p>
      <details class="book-more" :open="!!notes">
        <summary>Add a note for the crew</summary>
        <label>Note <textarea v-model="notes" name="notes" rows="2" placeholder="Added to the job's notes, where the crew sees it" /></label>
      </details>
      <p id="book-error" class="error" role="alert">{{ error }}</p>
      <menu>
        <button type="button" @click="emit('close')">Cancel</button>
        <button id="book-submit" type="submit" class="primary" :disabled="busy">{{ busy ? 'Booking…' : 'Book crew' }}</button>
      </menu>
    </form>
  </AppDialog>
</template>
