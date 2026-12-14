<script setup lang="ts">
// One thumbnail. The download link is fetched only when the tile scrolls into view.
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { extOf, isImage, itemLabel, urlFor, type EvidenceItem } from '../evidence';
import { fmtBytes, typeLabel } from '../format';

const props = defineProps<{ item: EvidenceItem; pending?: boolean }>();
defineEmits<{ open: [] }>();
const src = ref(props.item.url ?? '');
const failed = ref(false);
const img = ref<HTMLImageElement | null>(null);
const label = itemLabel(props.item, 'Photo');
const meta = [typeLabel(props.item.contentType) || extOf(props.item.filename).toUpperCase(), fmtBytes(props.item.sizeBytes)].filter(Boolean).join(' · ');
let io: IntersectionObserver | undefined;

const load = () => urlFor(props.item).then((u) => { src.value = u; }).catch(() => { failed.value = true; });

onMounted(() => {
  if (src.value || !isImage(props.item)) return;
  if ('IntersectionObserver' in window && img.value) {
    io = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) { io?.disconnect(); void load(); } });
    io.observe(img.value);
  } else void load();
});
// A thumbnail that could not load with no signal is tried again when signal is back.
function retry() {
  if (!failed.value) return;
  failed.value = false;
  if (!props.item.url) { src.value = ''; void load(); }
}
window.addEventListener('online', retry);
onBeforeUnmount(() => { io?.disconnect(); window.removeEventListener('online', retry); });
</script>

<template>
  <li>
    <button type="button" class="ev-tile" :title="label" :aria-label="`Open ${label}`" @click="$emit('open')">
      <img v-if="isImage(item) && !failed" ref="img" class="ev-thumb" :src="src || undefined" :alt="label" loading="lazy" @error="failed = true">
      <span v-else class="ev-file">
        <svg viewBox="0 0 24 24" width="34" height="34" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" aria-hidden="true"><path d="M6 2.75h8.5L19.25 7.5v13.75H6z" /><path d="M14.5 2.75V7.5h4.75" /></svg>
        <span class="ev-ext">{{ extOf(item.filename) }}</span>
      </span>
      <span class="ev-cap">{{ label }}</span>
      <span v-if="meta" class="ev-cap ev-meta">{{ meta }}</span>
      <span v-if="pending" class="ev-badge">Waiting to upload</span>
    </button>
  </li>
</template>
