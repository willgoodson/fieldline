<script setup lang="ts">
// One thumbnail. The download link is fetched only when the tile scrolls into view.
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { extOf, isImage, itemLabel, urlFor, type EvidenceItem } from '../evidence';

const props = defineProps<{ item: EvidenceItem; pending?: boolean }>();
defineEmits<{ open: [] }>();
const src = ref(props.item.url ?? '');
const failed = ref(false);
const img = ref<HTMLImageElement | null>(null);
const label = itemLabel(props.item, 'Photo');
let io: IntersectionObserver | undefined;

const load = () => urlFor(props.item).then((u) => { src.value = u; }).catch(() => { failed.value = true; });

onMounted(() => {
  if (src.value || !isImage(props.item)) return;
  if ('IntersectionObserver' in window && img.value) {
    io = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) { io?.disconnect(); void load(); } });
    io.observe(img.value);
  } else void load();
});
onBeforeUnmount(() => io?.disconnect());
</script>

<template>
  <li>
    <button type="button" class="ev-tile" :title="label" :aria-label="`Open ${label}`" @click="$emit('open')">
      <img v-if="isImage(item) && !failed" ref="img" class="ev-thumb" :src="src || undefined" :alt="label" loading="lazy">
      <span v-else class="ev-file" :aria-hidden="isImage(item) ? undefined : 'true'">{{ extOf(item.filename) }}</span>
      <span class="ev-cap">{{ label }}</span>
      <span v-if="pending" class="ev-badge">Waiting to upload</span>
    </button>
  </li>
</template>
