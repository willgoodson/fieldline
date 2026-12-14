<script setup lang="ts">
// Create job: type, priority, title, address, a pin on a small map and the job type's own fields.
import type { Map as LMap, Marker } from 'leaflet';
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { api } from '@/shared/api';
import AppDialog from '@/shared/components/AppDialog.vue';
import FieldControl from '@/shared/components/FieldControl.vue';
import { collectValues, fieldsFromSchema, rawFrom, type JsonSchema, type RawValues } from '@/shared/fields';
import L from '@/shared/leaflet';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';
import { centroid, type QueueJob, type ScheduleItem } from './util';

type JobTypeRow = { key: string; name: string; active: boolean; customFieldSchema?: unknown };
const props = defineProps<{ open: boolean; queue: QueueJob[]; items: ScheduleItem[] }>();
const emit = defineEmits<{ close: []; created: [jobId: string] }>();

const HINT = "Click the map to place the job (needed for routing and the field app's directions).";
const types = ref<JobTypeRow[]>([]);
const jobType = ref('');
const priority = ref('');
const title = ref('');
const description = ref('');
const line1 = ref('');
const city = ref('');
const state = ref('');
const raws = ref<RawValues>({});
const point = ref<{ type: 'Point'; coordinates: [number, number] } | null>(null);
const hint = ref(HINT);
const error = ref('');
const busy = ref(false);
const mapBox = ref<HTMLElement | null>(null);
let map: LMap | null = null;
let marker: Marker | null = null;

const specs = computed(() => {
  const jt = types.value.find((t) => t.key === jobType.value);
  return fieldsFromSchema((jt?.customFieldSchema ?? {}) as JsonSchema).map((f) => ({ ...f, required: false }));
});
watch(specs, (s) => { raws.value = Object.fromEntries(s.map((f) => [f.name, rawFrom(f, undefined)])); }, { immediate: true });

function initMap() {
  map?.remove();
  marker = null;
  if (!mapBox.value) return;
  const m = L.map(mapBox.value);
  map = m;
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; OpenStreetMap contributors' }).addTo(m);
  // Start where the work is: around the jobs on the board, else the US.
  const pts = [...props.queue, ...props.items.map((i) => i.job)].map((j) => centroid(j.location)).filter((p): p is [number, number] => !!p);
  setTimeout(() => {
    if (map !== m) return;
    m.invalidateSize();
    if (pts.length > 1) m.fitBounds(pts, { padding: [20, 20], maxZoom: 13 });
    else if (pts.length) m.setView(pts[0]!, 12);
    else m.setView([39.5, -98.35], 4);
  }, 30);
  m.on('click', (e) => {
    point.value = { type: 'Point', coordinates: [Number(e.latlng.lng.toFixed(6)), Number(e.latlng.lat.toFixed(6))] };
    if (marker) marker.setLatLng(e.latlng); else marker = L.marker(e.latlng).addTo(m);
    hint.value = `Pinned at ${e.latlng.lat.toFixed(5)}, ${e.latlng.lng.toFixed(5)}. Click again to move it.`;
  });
}

watch(() => props.open, async (open) => {
  if (!open) { map?.remove(); map = null; marker = null; return; }
  title.value = ''; description.value = ''; line1.value = ''; city.value = ''; state.value = ''; priority.value = '';
  point.value = null; hint.value = HINT; error.value = '';
  try {
    types.value = (await api.get('/job-types')).data.items.filter((t) => t.active) as JobTypeRow[];
  } catch (err) {
    toast(describeError(err), 'err');
    emit('close');
    return;
  }
  if (!types.value.length) { toast('No job types yet: add one under Workflows → Job types.', 'warn'); emit('close'); return; }
  jobType.value = types.value[0]!.key;
  await nextTick();
  initMap();
});
onBeforeUnmount(() => map?.remove());

async function submit() {
  let customData: Record<string, unknown>;
  try { customData = collectValues(specs.value, raws.value); } catch (err) { error.value = (err as Error).message; return; }
  const address = Object.fromEntries(Object.entries({ line1: line1.value, city: city.value, state: state.value }).map(([k, v]) => [k, v.trim()]).filter(([, v]) => v));
  busy.value = true;
  try {
    const { data: job } = await api.post('/jobs', {
      body: {
        jobType: jobType.value, title: title.value.trim(), description: description.value.trim() || null,
        ...(priority.value ? { priority: priority.value as 'emergency' | 'high' | 'normal' | 'low' } : {}),
        ...(Object.keys(address).length ? { address } : {}), ...(point.value ? { location: point.value } : {}),
        ...(Object.keys(customData).length ? { customData } : {}),
      },
      headers: { 'idempotency-key': crypto.randomUUID() },
    });
    toast(`Created ${job.number}${point.value ? '' : ' (no map location yet)'}`, point.value ? '' : 'warn');
    emit('created', job.id);
  } catch (err) {
    error.value = describeError(err);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <AppDialog id="new-job-dialog" class="wide" :open="open" title="Create job" @close="emit('close')">
    <form id="new-job-form" @submit.prevent="submit">
      <div class="form-row">
        <label>Job type <select v-model="jobType" name="jobType" required><option v-for="t in types" :key="t.key" :value="t.key">{{ t.name }}</option></select></label>
        <label>Priority
          <select v-model="priority" name="priority"><option value="">Job type default</option><option value="emergency">Emergency</option><option value="high">High</option><option value="normal">Normal</option><option value="low">Low</option></select>
        </label>
      </div>
      <label>Title <input v-model="title" name="title" required maxlength="300" placeholder="e.g. Fiber cut at 5th &amp; Lamar"></label>
      <label>Notes <textarea v-model="description" name="description" rows="2" placeholder="What the caller said, access notes…" /></label>
      <div class="form-row">
        <label>Street <input v-model="line1" name="line1"></label>
        <label>City <input v-model="city" name="city"></label>
        <label>State <input v-model="state" name="state" maxlength="20"></label>
      </div>
      <div class="pick-map-wrap">
        <span id="pick-hint" class="muted small">{{ hint }}</span>
        <div id="pick-map" ref="mapBox" />
      </div>
      <details v-show="specs.length" id="new-job-fields-box">
        <summary>Job details (optional now; steps ask for them when needed)</summary>
        <div id="new-job-fields" class="form-fields">
          <FieldControl v-for="f in specs" :key="f.name" :model-value="raws[f.name]!" :spec="f" @update:model-value="raws[f.name] = $event" />
        </div>
      </details>
      <p id="new-job-error" class="error" role="alert">{{ error }}</p>
      <menu>
        <button type="button" @click="emit('close')">Cancel</button>
        <button type="submit" class="primary" :disabled="busy">Create job</button>
      </menu>
    </form>
  </AppDialog>
</template>
