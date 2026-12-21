<script setup lang="ts">
// Every queued and booked job on a map; markers are coloured by priority (hollow = unscheduled) and follow light/dark.
import type { LayerGroup, Map as LMap } from 'leaflet';
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import L from '@/shared/leaflet';
import { themePref } from '@/shared/theme';
import { centroid, cssVar, type CardJob, type QueueJob, type ScheduleItem } from './util';

const props = defineProps<{ queue: QueueJob[]; items: ScheduleItem[]; q: string; selectedJobId: string | null; active: boolean }>();
const emit = defineEmits<{ open: [jobId: string] }>();
const box = ref<HTMLElement | null>(null);
let map: LMap | null = null;
let markers: LayerGroup | null = null;
let fitted = false;
/** Jobs on the board with no map location: said under the legend, so a missing marker is not a mystery. */
const unplaced = ref(0);

const matches = (job: { number: string; title: string }) => !props.q
  || job.number.toLowerCase().includes(props.q.toLowerCase()) || job.title.toLowerCase().includes(props.q.toLowerCase());

function draw() {
  if (!map || !markers) return;
  markers.clearLayers();
  const points: [number, number][] = [];
  let missing = 0;
  const add = (job: CardJob, scheduled: boolean, label: string) => {
    const at = centroid(job.location);
    if (!at) { missing++; return; }
    points.push(at);
    const known = ['emergency', 'high', 'normal', 'low'].includes(job.priority) ? job.priority : 'normal';
    const color = cssVar(`--${known}`);
    const m = L.circleMarker(at, {
      radius: job.id === props.selectedJobId ? 10 : 7,
      color, weight: 3, fillColor: scheduled ? color : cssVar('--panel'), fillOpacity: 0.95,
    });
    m.bindTooltip(`${job.number} · ${job.title}${label ? ` · ${label}` : ''}`);
    m.on('click', () => emit('open', job.id));
    markers!.addLayer(m);
  };
  for (const j of props.queue) add(j, false, 'unscheduled');
  for (const i of props.items) if (matches(i.job)) add(i.job, true, i.crew.name);
  unplaced.value = missing;
  if (!props.active) return;
  if (points.length && !fitted) {
    map.fitBounds(points, { padding: [30, 30], maxZoom: 13 });
    fitted = true;
  }
  const m = map;
  setTimeout(() => { if (map === m) m.invalidateSize(); }, 0);
}

onMounted(() => {
  if (!box.value) return;
  map = L.map(box.value, { zoomControl: true }).setView([39.5, -98.35], 4);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; OpenStreetMap contributors' }).addTo(map);
  markers = L.layerGroup().addTo(map);
  draw();
});
onBeforeUnmount(() => { map?.remove(); map = null; });
watch(() => [props.queue, props.items, props.q, props.selectedJobId], draw);
watch(themePref, () => nextTick(draw));
// Hidden while the schedule view is on: size it (and fit it to the jobs the first time) once it shows.
watch(() => props.active, (on) => { if (on) nextTick(() => { map?.invalidateSize(); draw(); }); });
</script>

<template>
  <section v-show="active" class="map-wrap" aria-label="Map">
    <div id="map" ref="box" />
    <div class="legend">
      <span><i class="dot p-emergency" />Emergency</span>
      <span><i class="dot p-high" />High</span>
      <span><i class="dot p-normal" />Normal</span>
      <span><i class="dot p-low" />Low</span>
      <span><i class="ring" />Unscheduled</span>
      <span v-if="unplaced" class="muted">· {{ unplaced }} without a location</span>
    </div>
  </section>
</template>
