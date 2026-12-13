// Today's stops on a map: numbered pins in route order, my position, and "Navigate to next stop".
// Leaflet is loaded the first time the map is shown, from /vendor/leaflet/ (cached by the service worker).
import { addressText as postal } from '/shared/app.js';
import { el } from '/shared/app.js';
import { currentPoint } from './offline.js';

let leaflet = null;
function loadLeaflet() {
  if (window.L) return Promise.resolve(window.L);
  leaflet ??= new Promise((resolve, reject) => {
    document.head.append(el('link', { rel: 'stylesheet', href: '/vendor/leaflet/leaflet.css' }));
    const s = el('script', { src: '/vendor/leaflet/leaflet.js' });
    s.onload = () => resolve(window.L);
    s.onerror = () => { leaflet = null; reject(new Error('The map could not load.')); };
    document.head.append(s);
  });
  return leaflet;
}

/** First coordinate of a GeoJSON Point / LineString / Polygon (as [lon, lat]), or null. */
export function firstCoordinate(geo) {
  let c = geo?.coordinates;
  while (Array.isArray(c) && Array.isArray(c[0])) c = c[0];
  return Array.isArray(c) && c.length >= 2 && Number.isFinite(c[0]) && Number.isFinite(c[1]) ? c : null;
}

const addressText = (job) => postal(job.address);

/** Driving directions to a job in the phone's maps app (Google Maps URLs open the app on Android and iOS). */
export function directionsUrl(job) {
  const c = firstCoordinate(job.location);
  const dest = c ? `${c[1]},${c[0]}` : addressText(job);
  return dest ? `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(dest)}&travelmode=driving` : null;
}

const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

let map = null;
let layer = null;

/**
 * Draws `stops` (today's bookings in route order: { booking, job, n }) into `container`.
 * `onOpen(jobId)` runs when a pin's "Open job" is tapped.
 */
export async function renderTodayMap(container, stops, { onOpen }) {
  const L = await loadLeaflet();
  const pinned = stops.map((s) => ({ ...s, c: firstCoordinate(s.job.location) })).filter((s) => s.c);
  if (!map || map.getContainer() !== container) {
    map?.remove();
    map = L.map(container, { zoomControl: true, attributionControl: true });
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; OpenStreetMap contributors' }).addTo(map);
    layer = L.layerGroup().addTo(map);
  }
  layer.clearLayers();
  const bounds = [];
  for (const s of pinned) {
    const done = s.booking.status === 'completed';
    const icon = L.divIcon({ className: '', html: `<span class="stop-pin${done ? ' done' : ''}${s.next ? ' next' : ''}">${s.n}</span>`, iconSize: [30, 30], iconAnchor: [15, 15] });
    const latlng = [s.c[1], s.c[0]];
    bounds.push(latlng);
    const popup = el('div', { class: 'stop-popup' },
      el('strong', {}, `${s.n}. ${s.job.number}`), el('div', {}, s.job.title),
      el('button', { type: 'button', class: 'primary', onclick: () => onOpen(s.job.id) }, 'Open job'));
    L.marker(latlng, { icon, title: `Stop ${s.n}: ${s.job.number}`, keyboard: true }).bindPopup(popup).addTo(layer);
  }
  if (pinned.length > 1) L.polyline(bounds, { color: cssVar('--accent'), weight: 3, opacity: 0.6, dashArray: '6 6' }).addTo(layer);
  if (bounds.length) map.fitBounds(bounds, { padding: [30, 30], maxZoom: 15 });
  else map.setView([30.27, -97.74], 10);
  // My position, if the phone allows it. Never blocks the map.
  currentPoint().then((p) => {
    if (!p || !map) return;
    const me = [p.coordinates[1], p.coordinates[0]];
    L.circleMarker(me, { radius: 8, weight: 3, color: cssVar('--panel'), fillColor: cssVar('--ok'), fillOpacity: 1 })
      .bindTooltip('You are here').addTo(layer);
    if (bounds.length) map.fitBounds([...bounds, me], { padding: [30, 30], maxZoom: 15 });
  });
  setTimeout(() => map?.invalidateSize(), 50);
  return { pinned: pinned.length, unpinned: stops.length - pinned.length };
}

export function forgetMap() {
  map?.remove();
  map = null;
}
