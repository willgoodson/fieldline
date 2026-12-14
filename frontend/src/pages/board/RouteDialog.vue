<script setup lang="ts">
// Suggested order for one crew's day, by straight-line distance between the jobs.
import { computed, ref, watch } from 'vue';
import { api, type Answer } from '@/shared/api';
import AppDialog from '@/shared/components/AppDialog.vue';
import { humanize } from '@/shared/format';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';
import { addDays, fmtDay, type CrewRow } from './util';

type Route = Answer<'/crews/{id}/route', 'get'>;
const props = defineProps<{ open: boolean; crew: CrewRow | null; day: Date }>();
const emit = defineEmits<{ close: []; applied: [] }>();

const route = ref<Route | null>(null);
const summary = ref('');
const error = ref('');
const busy = ref(false);

const range = computed(() => {
  const from = new Date(props.day.getFullYear(), props.day.getMonth(), props.day.getDate());
  return { from: from.toISOString(), to: addDays(from, 1).toISOString() };
});
const title = computed(() => (props.crew ? `${props.crew.name} · ${fmtDay(props.day)}` : 'Route'));
const wasAt = computed(() => new Map((route.value?.current.stops ?? []).map((s) => [s.assignmentId, s.position])));

watch(() => props.open, async (open) => {
  if (!open || !props.crew) return;
  route.value = null;
  error.value = '';
  summary.value = 'Working out the shortest order…';
  busy.value = true;
  try {
    const r = (await api.get('/crews/{id}/route', { path: { id: props.crew.id }, query: range.value })).data;
    route.value = r;
    summary.value = r.changed
      ? `Suggested order: about ${r.suggested.km} km between jobs instead of ${r.current.km} km (${r.savedKm} km less).`
      : `This day is already in the shortest order we can find (about ${r.current.km} km between jobs).`;
    busy.value = false;
  } catch (err) {
    summary.value = '';
    error.value = describeError(err);
  }
});

async function apply() {
  const crew = props.crew;
  const r = route.value;
  if (!crew || !r) return;
  busy.value = true;
  try {
    const order = r.suggested.stops.filter((s) => s.status === 'scheduled').map((s) => s.assignmentId);
    const { data } = await api.post('/crews/{id}/route/apply', { path: { id: crew.id }, body: { ...range.value, order } });
    toast(`${crew.name}: ${data.moved} booking${data.moved === 1 ? '' : 's'} re-timed into route order`);
    emit('applied');
  } catch (err) {
    error.value = (err as { body?: { code?: string } }).body?.code === 'route_changed' ? 'The day changed since this was worked out. Close and open Route again.' : describeError(err);
    busy.value = false;
  }
}
</script>

<template>
  <AppDialog id="route-dialog" class="route-dialog" :open="open" :title="title" @close="emit('close')">
    <form id="route-form" @submit.prevent="apply">
      <p id="route-summary" class="muted">{{ summary }}</p>
      <ol id="route-list" class="route-list">
        <li v-for="s in route?.suggested.stops ?? []" :key="s.assignmentId" :class="{ fixed: s.status !== 'scheduled' }">
          <span class="stop">{{ s.number }} · {{ s.title }}</span>
          <span class="muted small">{{ [
            s.status === 'scheduled' ? null : `${humanize(s.status)}, stays first`,
            s.location ? (s.legKm === null ? 'start' : `${s.legKm} km from previous`) : 'no location, goes last',
            wasAt.get(s.assignmentId) !== s.position ? `was #${wasAt.get(s.assignmentId)}` : null,
          ].filter(Boolean).join(' · ') }}</span>
        </li>
      </ol>
      <p class="muted small">Distances are straight lines between job locations, so they compare orders rather than predict drive time. Applying keeps each booking's length and only re-times bookings that are still scheduled.</p>
      <p id="route-error" class="error" role="alert">{{ error }}</p>
      <menu>
        <button type="button" @click="emit('close')">Close</button>
        <button id="route-apply" type="submit" class="primary" :disabled="busy || !route?.changed">Use this order</button>
      </menu>
    </form>
  </AppDialog>
</template>
