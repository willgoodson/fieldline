<script setup lang="ts">
// Map of the job's location. A point can be placed, dragged or clicked into place while `editing`; a line or area
// from GIS is drawn but never changed here. `pin` is [lon, lat] or null.
import type { Map as LMap, Marker } from 'leaflet';
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import L from '@/shared/leaflet';

type LonLat = [number, number];
const props = defineProps<{ location: { type?: string; coordinates?: unknown } | null; pin: LonLat | null; editing: boolean }>();
const emit = defineEmits<{ 'update:pin': [pin: LonLat] }>();
const box = ref<HTMLElement | null>(null);
let map: LMap | null = null;
let marker: Marker | null = null;
const isPoint = () => !props.location || props.location.type === 'Point';
const round = (n: number) => +n.toFixed(6);

function drawMarker() {
  if (!map) return;
  if (!props.pin) { marker?.remove(); marker = null; return; }
  const ll: [number, number] = [props.pin[1], props.pin[0]];
  if (!marker) {
    marker = L.marker(ll, { draggable: true, title: 'Job location', alt: 'Job location' }).addTo(map);
    marker.on('dragend', () => { const p = marker!.getLatLng(); emit('update:pin', [round(p.lng), round(p.lat)]); });
  } else marker.setLatLng(ll);
  // A pin placed from a typed address can be far from the map's view: bring it into view.
  if (props.editing && !map.getBounds().contains(ll)) map.setView(ll, Math.max(map.getZoom(), 16));
  if (props.editing) marker.dragging?.enable(); else marker.dragging?.disable();
}

function init() {
  destroy();
  if (!box.value) return;
  map = L.map(box.value, { zoomControl: true, scrollWheelZoom: false, zoomAnimation: false, fadeAnimation: false, markerZoomAnimation: false });
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; OpenStreetMap contributors' }).addTo(map);
  const loc = props.location;
  if (loc && loc.type !== 'Point') {
    const layer = L.geoJSON(loc as never).addTo(map);
    map.fitBounds(layer.getBounds(), { padding: [20, 20], maxZoom: 17 });
  } else if (loc) {
    const c = loc.coordinates as LonLat;
    map.setView([c[1], c[0]], 16);
  } else {
    map.setView([39.5, -98.35], 4);
  }
  drawMarker();
  map.on('click', (e) => {
    if (!props.editing || !isPoint()) return;
    emit('update:pin', [round(e.latlng.lng), round(e.latlng.lat)]);
  });
  const m = map;
  setTimeout(() => { if (map === m) m.invalidateSize({ animate: false }); }, 50);
}

function destroy() {
  map?.remove();
  map = null;
  marker = null;
}

onMounted(init);
onBeforeUnmount(destroy);
watch(() => JSON.stringify(props.location), init);
watch(() => props.pin, drawMarker);
watch(() => props.editing, drawMarker);
</script>

<template>
  <div ref="box" id="job-map" role="img" aria-label="Map of the job location" :class="{ editing }" />
</template>
