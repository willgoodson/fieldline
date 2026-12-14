<script setup lang="ts">
// Today's stops on a map: numbered pins in route order, my position, and "Navigate to next stop".
// Leaflet loads the first time the map is shown.
import { nextTick, onBeforeUnmount, ref, watch } from 'vue';
import type { Map as LMap, LayerGroup } from 'leaflet';
import { currentPoint } from './offline';
import { openJob, state, todayStops } from './store';
import { firstCoordinate } from './util';

const props = defineProps<{ stops: ReturnType<typeof todayStops> }>();
const box = ref<HTMLDetailsElement | null>(null);
const container = ref<HTMLElement | null>(null);
const note = ref('');
const MAP_OPEN = 'fieldline.field.todayMap';
const open = ref(localStorage.getItem(MAP_OPEN) === '1');

let map: LMap | null = null;
let layer: LayerGroup | null = null;
const cssVar = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

function onToggle() {
  open.value = !!box.value?.open;
  localStorage.setItem(MAP_OPEN, open.value ? '1' : '0');
  if (open.value) void draw();
}

async function draw() {
  await nextTick();
  const el = container.value;
  if (!el || !open.value) return;
  try {
    const { default: L } = await import('@/shared/leaflet');
    const pinned = props.stops.map((s) => ({ ...s, c: firstCoordinate(s.job.location) })).filter((s): s is typeof s & { c: [number, number] } => !!s.c);
    if (!map || map.getContainer() !== el) {
      map?.remove();
      map = L.map(el, { zoomControl: true, attributionControl: true });
      L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; OpenStreetMap contributors' }).addTo(map);
      layer = L.layerGroup().addTo(map);
    }
    layer!.clearLayers();
    const bounds: [number, number][] = [];
    for (const s of pinned) {
      const done = s.booking.status === 'completed';
      const icon = L.divIcon({ className: '', html: `<span class="stop-pin${done ? ' done' : ''}${s.next ? ' next' : ''}">${s.n}</span>`, iconSize: [30, 30], iconAnchor: [15, 15] });
      const latlng: [number, number] = [s.c[1], s.c[0]];
      bounds.push(latlng);
      const popup = document.createElement('div');
      popup.className = 'stop-popup';
      const strong = Object.assign(document.createElement('strong'), { textContent: `${s.n}. ${s.job.number}` });
      const title = Object.assign(document.createElement('div'), { textContent: s.job.title });
      const btn = Object.assign(document.createElement('button'), { type: 'button', className: 'primary', textContent: 'Open job' });
      btn.addEventListener('click', () => void openJob(s.job.id));
      popup.append(strong, title, btn);
      L.marker(latlng, { icon, title: `Stop ${s.n}: ${s.job.number}`, keyboard: true }).bindPopup(popup).addTo(layer!);
    }
    if (pinned.length > 1) L.polyline(bounds, { color: cssVar('--accent'), weight: 3, opacity: 0.6, dashArray: '6 6' }).addTo(layer!);
    if (bounds.length) map.fitBounds(bounds, { padding: [30, 30], maxZoom: 15 });
    else map.setView([30.27, -97.74], 10);
    // My position, if the phone allows it. Never blocks the map.
    void currentPoint().then((p) => {
      if (!p || !map) return;
      const me: [number, number] = [p.coordinates[1], p.coordinates[0]];
      L.circleMarker(me, { radius: 8, weight: 3, color: cssVar('--panel'), fillColor: cssVar('--ok'), fillOpacity: 1 }).bindTooltip('You are here').addTo(layer!);
      if (bounds.length) map.fitBounds([...bounds, me], { padding: [30, 30], maxZoom: 15 });
    });
    setTimeout(() => map?.invalidateSize(), 50);
    const unpinned = props.stops.length - pinned.length;
    note.value = !pinned.length ? "None of today's stops has a location on the map yet."
      : unpinned ? `${unpinned} stop${unpinned === 1 ? ' has' : 's have'} no location and ${unpinned === 1 ? 'is' : 'are'} not shown.` : '';
  } catch (err) {
    note.value = state.stale ? 'The map needs signal the first time it opens.' : (err instanceof Error ? err.message : 'The map could not load.');
  }
}

watch(() => props.stops, () => { if (open.value) void draw(); });
onBeforeUnmount(() => { map?.remove(); map = null; });
defineExpose({ draw });
void nextTick(() => { if (open.value) void draw(); });
</script>

<template>
  <details id="today-map-box" ref="box" class="today-map-box" :open="open" @toggle="onToggle">
    <summary>Map of today's stops</summary>
    <div id="today-map" ref="container" class="today-map" role="region" aria-label="Map of today's stops" />
    <p id="today-map-note" class="muted small">{{ note }}</p>
  </details>
</template>
