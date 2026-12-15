<script setup lang="ts">
// Every queued and booked job on a map; markers are coloured by priority (hollow = unscheduled) and follow light/dark.
import type { LayerGroup, Map as LMap } from 'leaflet';
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import L from '@/shared/leaflet';
import { themePref } from '@/shared/theme';
import { centroid, cssVar, type CardJob, type QueueJob, type ScheduleItem } from './util';

const props = defineProps<{ queue: QueueJob[]; items: ScheduleItem[]; q: string; selectedJobId: string | null }>();
const emit = defineEmits<{ open: [jobId: string] }>();
const box = ref<HTMLElement | null>(null);
let map: LMap | null = null;
let markers: LayerGroup | null = null;
let fitted = false;
const expanded = ref(localStorage.getItem('fieldline.board.mapExpanded') === '1');
function toggleSize() {
  expanded.value = !expanded.value;
  localStorage.setItem('fieldline.board.mapExpanded', expanded.value ? '1' : '0');
  nextTick(() => map?.invalidateSize());
}

const matches = (job: { number: string; title: string }) => !props.q
  || job.number.toLowerCase().includes(props.q.toLowerCase()) || job.title.toLowerCase().includes(props.q.toLowerCase());

function draw() {
  if (!map || !markers) return;
  markers.clearLayers();
  const points: [number, number][] = [];
  const add = (job: CardJob, scheduled: boolean, label: string) => {
    const at = centroid(job.location);
    if (!at) return;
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
</script>

<template>
  <section class="map-wrap" :class="{ expanded }" aria-label="Map">
    <div id="map" ref="box" />
    <button class="map-size small" type="button" :aria-pressed="expanded" @click="toggleSize">{{ expanded ? 'Show schedule' : 'Expand map' }}</button>
    <div class="legend">
      <span><i class="dot p-emergency" />Emergency</span>
      <span><i class="dot p-high" />High</span>
      <span><i class="dot p-normal" />Normal</span>
      <span><i class="dot p-low" />Low</span>
      <span><i class="ring" />Unscheduled</span>
    </div>
  </section>
</template>
