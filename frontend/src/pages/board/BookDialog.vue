<script setup lang="ts">
// Book a crew for a job: crew, day, start and length. A crew from another company asks before the job moves over.
import { ref, watch } from 'vue';
import { api } from '@/shared/api';
import AppDialog from '@/shared/components/AppDialog.vue';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';
import { confirmOrgMove } from './orgMove';
import type { CrewRow } from './util';
import { ymd } from './util';

const props = defineProps<{ open: boolean; job: { id: string; number: string; title: string } | null; crews: CrewRow[]; crewId?: string; day: Date }>();
const emit = defineEmits<{ close: []; booked: [job: { id: string; number: string }, start: Date, conflicts: { jobNumber: string }[] | undefined] }>();

const crewId = ref('');
const date = ref('');
const start = ref('08:00');
const hours = ref('3');
const notes = ref('');
const error = ref('');
const busy = ref(false);

watch(() => props.open, (open) => {
  if (!open) return;
  crewId.value = props.crewId ?? props.crews[0]?.id ?? '';
  date.value = ymd(props.day);
  start.value = '08:00';
  hours.value = '3';
  notes.value = '';
  error.value = '';
});

async function submit() {
  const job = props.job;
  if (!job) return;
  const [y, mo, d] = date.value.split('-').map(Number) as [number, number, number];
  const [h, mi] = start.value.split(':').map(Number) as [number, number];
  const from = new Date(y, mo - 1, d, h, mi);
  const to = new Date(from.getTime() + Number(hours.value) * 3_600_000);
  busy.value = true;
  try {
    const book = (reassignOrg?: boolean) => api.post('/jobs/{id}/assignments', {
      path: { id: job.id },
      body: {
        crewId: crewId.value, windowStart: from.toISOString(), windowEnd: to.toISOString(),
        estimatedMinutes: Math.round(Number(hours.value) * 60), advance: true,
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
    <form id="book-form" @submit.prevent="submit">
      <p id="book-job" class="muted">{{ job ? `${job.number} · ${job.title}` : '' }}</p>
      <label>Crew <select v-model="crewId" name="crewId" required><option v-for="c in crews" :key="c.id" :value="c.id">{{ c.name }}</option></select></label>
      <div class="form-row">
        <label>Date <input v-model="date" name="date" type="date" required></label>
        <label>Start <input v-model="start" name="start" type="time" required></label>
        <label>Hours <input v-model="hours" name="hours" type="number" min="0.5" max="24" step="0.5" required></label>
      </div>
      <label>Note for the job <textarea v-model="notes" name="notes" rows="2" placeholder="Added to the job's notes, where the crew sees it" /></label>
      <p id="book-error" class="error" role="alert">{{ error }}</p>
      <menu>
        <button type="button" @click="emit('close')">Cancel</button>
        <button id="book-submit" type="submit" class="primary" :disabled="busy">Book crew</button>
      </menu>
    </form>
  </AppDialog>
</template>
