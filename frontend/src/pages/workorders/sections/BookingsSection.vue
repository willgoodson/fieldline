<script setup lang="ts">
// Crew bookings: see them, change the time or notes, cancel one. New bookings are made on the dispatch board, where the
// crews' days are laid out.
import { computed } from 'vue';
import { api, ifMatch } from '@/shared/api';
import { askFields, confirmDialog } from '@/shared/dialogs';
import { cap, fmtWindow, humanize } from '@/shared/format';
import { describeError } from '@/shared/problem';
import { crewName } from '@/shared/reference';
import { toast } from '@/shared/toast';
import CardSection from '../CardSection.vue';
import type { Abilities, Assignment } from '../util';

const props = defineProps<{ jobId: string; assignments: Assignment[]; can: Abilities }>();
const emit = defineEmits<{ changed: [] }>();
const LIVE = ['scheduled', 'en_route', 'on_site'];
const sorted = computed(() => [...props.assignments].sort((a, b) => (Number(LIVE.includes(b.status)) - Number(LIVE.includes(a.status))) || a.windowStart.localeCompare(b.windowStart)));

async function patch(a: Assignment, body: Record<string, unknown>, ok: string) {
  try {
    await api.patch('/assignments/{id}', { path: { id: a.id }, body: body as never, headers: ifMatch(a.version) });
    toast(ok);
  } catch (err) {
    toast((err as { status?: number }).status === 412 ? 'That booking changed while you had it open. Showing the latest.' : describeError(err), 'err');
  }
  emit('changed');
}

async function edit(a: Assignment) {
  const v = await askFields(`Change ${crewName(a.crewId)}'s booking`, [
    { name: 'windowStart', label: 'Starts', type: 'datetime', required: true },
    { name: 'windowEnd', label: 'Ends', type: 'datetime', required: true },
    { name: 'notes', label: 'Notes for the crew', type: 'textarea', required: false },
  ], { initial: { windowStart: a.windowStart, windowEnd: a.windowEnd, notes: a.notes ?? '' }, okLabel: 'Save booking' });
  if (!v) return;
  const notes = typeof v.notes === 'string' && v.notes.trim() ? v.notes.trim() : null;
  await patch(a, { windowStart: v.windowStart, windowEnd: v.windowEnd, notes }, 'Booking saved');
}

async function cancel(a: Assignment) {
  if (!await confirmDialog({
    title: `Cancel ${crewName(a.crewId)}'s booking?`,
    message: 'The crew stops seeing this job on that day. The booking stays in the history as cancelled.',
    okLabel: 'Cancel booking', cancelLabel: 'Keep booking', danger: true,
  })) return;
  await patch(a, { status: 'cancelled' }, 'Booking cancelled');
}
</script>

<template>
  <CardSection title="Crew bookings">
    <ul v-if="sorted.length" class="plain">
      <li v-for="a in sorted" :key="a.id" :class="{ muted: a.status === 'cancelled' }" class="ref-line">
        <div>
          <strong>{{ crewName(a.crewId) }}</strong>{{ ' ' }}
          <span class="chip" :class="`status-${a.status}`">{{ cap(humanize(a.status)) }}</span>
          <span class="small block">{{ fmtWindow(a.windowStart, a.windowEnd) }}</span>
          <span v-if="a.notes" class="muted small block">{{ a.notes }}</span>
        </div>
        <div v-if="can.book && ['scheduled', 'en_route'].includes(a.status)" class="task-actions">
          <button class="small" type="button" @click="edit(a)">Change booking…</button>
          <button class="small danger" type="button" @click="cancel(a)">Cancel booking…</button>
        </div>
      </li>
    </ul>
    <p v-else class="muted">Not booked yet.</p>
    <p class="small"><a :href="`/board/?job=${encodeURIComponent(jobId)}`">{{ sorted.length ? 'See it on the dispatch board' : 'Book a crew on the dispatch board' }}</a></p>
  </CardSection>
</template>
