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

const HINT = "Pick a suggestion or click the map to drop a pin. Routing and the crew's directions use it.";
const types = ref<JobTypeRow[]>([]);
const jobType = ref('');
const priority = ref('');
const title = ref('');
const description = ref('');
const line1 = ref('');
const city = ref('');
const state = ref('');
const zip = ref('');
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

// Address suggestions come from the server (GET /geocode: US Census for exact house numbers, then OpenStreetMap),
// favouring the area the map shows. Picking one fills the address and drops the pin. Dropping or moving the pin by
// hand looks the address up the other way (GET /geocode/reverse).
type Suggestion = { label: string; line1: string; city: string; state: string; zip: string; lat: number; lon: number; exact: boolean };
const suggestions = ref<Suggestion[]>([]);
const active = ref(-1);
let searchTimer: ReturnType<typeof setTimeout> | undefined;
let searchSeq = 0;

function onAddressInput() {
  clearTimeout(searchTimer);
  if (line1.value.trim().length < 3) { suggestions.value = []; return; }
  const q = [line1.value, city.value, state.value, zip.value].map((v) => v.trim()).filter(Boolean).join(', ');
  searchTimer = setTimeout(() => search(q), 300);
}

async function search(q: string) {
  const seq = ++searchSeq;
  const c = map?.getCenter();
  try {
    const { data } = await api.get('/geocode', { query: { q, ...(c ? { lat: c.lat, lon: c.lng } : {}) } });
    if (seq !== searchSeq) return;
    suggestions.value = data.items;
    active.value = -1;
  } catch { if (seq === searchSeq) suggestions.value = []; }
}

let reverseSeq = 0;
async function reverse(lat: number, lon: number) {
  const seq = ++reverseSeq;
  try {
    const { data } = await api.get('/geocode/reverse', { query: { lat, lon } });
    if (seq !== reverseSeq || !data.item) return;
    line1.value = data.item.line1; city.value = data.item.city; state.value = data.item.state; zip.value = data.item.zip;
    hint.value = `Pinned near ${data.item.label}${data.item.exact ? '' : ' (street only: check the house number)'}. Click again to move it.`;
  } catch { /* keep what was typed */ }
}

function putMarker(lat: number, lon: number) {
  point.value = { type: 'Point', coordinates: [Number(lon.toFixed(6)), Number(lat.toFixed(6))] };
  if (!map) return;
  const at = L.latLng(lat, lon);
  if (marker) { marker.setLatLng(at); return; }
  marker = L.marker(at, { draggable: true }).addTo(map);
  marker.on('dragend', () => { const p = marker!.getLatLng(); setPinByHand(p.lat, p.lng); });
}

function placePin(lat: number, lon: number, note: string) {
  putMarker(lat, lon);
  map?.setView(L.latLng(lat, lon), 17);
  hint.value = note;
}

function setPinByHand(lat: number, lon: number) {
  putMarker(lat, lon);
  hint.value = `Pinned at ${lat.toFixed(5)}, ${lon.toFixed(5)}. Looking up the address…`;
  void reverse(lat, lon);
}

function pick(s: Suggestion) {
  line1.value = s.line1; city.value = s.city; state.value = s.state; zip.value = s.zip;
  reverseSeq++; // a pick wins over a lookup still on its way
  suggestions.value = [];
  placePin(s.lat, s.lon, `Pinned at ${s.label}${s.exact ? '' : ' (street only: place the pin on the house)'}. Click the map to adjust.`);
}

function onStreetKey(e: KeyboardEvent) {
  if (!suggestions.value.length) return;
  if (e.key === 'ArrowDown') { e.preventDefault(); active.value = (active.value + 1) % suggestions.value.length; }
  else if (e.key === 'ArrowUp') { e.preventDefault(); active.value = (active.value - 1 + suggestions.value.length) % suggestions.value.length; }
  else if (e.key === 'Enter' && active.value >= 0) { e.preventDefault(); pick(suggestions.value[active.value]!); }
  else if (e.key === 'Escape') { e.stopPropagation(); suggestions.value = []; }
}
const closeSuggestions = () => setTimeout(() => { suggestions.value = []; }, 150);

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
  m.on('click', (e) => setPinByHand(e.latlng.lat, e.latlng.lng));
}

watch(() => props.open, async (open) => {
  if (!open) { map?.remove(); map = null; marker = null; return; }
  title.value = ''; description.value = ''; line1.value = ''; city.value = ''; state.value = ''; zip.value = ''; priority.value = '';
  point.value = null; hint.value = HINT; error.value = ''; suggestions.value = [];
  try {
    types.value = (await api.get('/job-types')).data.items.filter((t) => t.active) as JobTypeRow[];
  } catch (err) {
    toast(describeError(err), 'err');
    emit('close');
    return;
  }
  if (!types.value.length) { toast('No job types yet: add one under Workflows → Job types.', 'warn'); emit('close'); return; }
  // No silent default: a wrong job type picks the wrong workflow. With only one type there is nothing to choose.
  jobType.value = types.value.length === 1 ? types.value[0]!.key : '';
  await nextTick();
  initMap();
});
onBeforeUnmount(() => map?.remove());

async function submit() {
  let customData: Record<string, unknown>;
  try { customData = collectValues(specs.value, raws.value); } catch (err) { error.value = (err as Error).message; return; }
  const address = Object.fromEntries(Object.entries({ line1: line1.value, city: city.value, state: state.value, postcode: zip.value }).map(([k, v]) => [k, v.trim()]).filter(([, v]) => v));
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
    // Without a pin the job can't be scheduled yet, so the toast offers the way to fix it, on the job page's editor.
    if (point.value) toast(`Created ${job.number}`);
    else toast(`Created ${job.number}. It has no map location yet.`, 'warn', { label: 'Add location', run: () => { location.href = `/workorders/#job=${encodeURIComponent(job.id)}&locate=1`; } });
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
      <p class="form-section">What</p>
      <label>Title <input v-model="title" name="title" required maxlength="300" placeholder="e.g. Fiber cut at 5th &amp; Lamar"></label>
      <div class="form-row">
        <label>Job type <select v-model="jobType" name="jobType" required><option value="" disabled>Choose a job type</option><option v-for="t in types" :key="t.key" :value="t.key">{{ t.name }}</option></select></label>
        <label>Priority
          <select v-model="priority" name="priority"><option value="">Job type default</option><option value="emergency">Emergency</option><option value="high">High</option><option value="normal">Normal</option><option value="low">Low</option></select>
        </label>
      </div>
      <label><span>Notes <span class="muted">(optional)</span></span><textarea v-model="description" name="description" rows="2" placeholder="What the caller said, access notes…" /></label>
      <p class="form-section">Where</p>
      <div class="form-row addr-row">
        <label class="addr-field">Street
          <input v-model="line1" name="line1" autocomplete="off" placeholder="Start typing an address" role="combobox" :aria-expanded="suggestions.length > 0" aria-controls="addr-suggest" @input="onAddressInput" @keydown="onStreetKey" @blur="closeSuggestions">
          <ul v-if="suggestions.length" id="addr-suggest" class="addr-suggest" role="listbox">
            <li v-for="(s, i) in suggestions" :key="i" role="option" :class="{ active: i === active }" :aria-selected="i === active" @mousedown.prevent="pick(s)">{{ s.label }}</li>
          </ul>
        </label>
        <label>City <input v-model="city" name="city" @input="onAddressInput"></label>
        <label>State <input v-model="state" name="state" maxlength="20" @input="onAddressInput"></label>
        <label>ZIP <input v-model="zip" name="zip" maxlength="10" inputmode="numeric" @input="onAddressInput"></label>
      </div>
      <div class="pick-map-wrap">
        <div id="pick-map" ref="mapBox" />
        <span id="pick-hint" class="muted small" :class="{ pinned: !!point }" aria-live="polite">{{ hint }}</span>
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
        <button type="submit" class="primary" :disabled="busy">{{ busy ? 'Creating…' : 'Create job' }}</button>
      </menu>
    </form>
  </AppDialog>
</template>
