<script setup lang="ts">
// Thumbnails of photos and files; a click opens the full-screen viewer. `local` are queued photos (blob URLs),
// listed first and marked "Waiting to upload".
import { computed, ref } from 'vue';
import type { EvidenceItem } from '../evidence';
import PhotoTile from './PhotoTile.vue';
import PhotoViewer from './PhotoViewer.vue';

const props = defineProps<{
  attachments: EvidenceItem[];
  local?: EvidenceItem[];
  /** The field app lets people delete their own photos: resolves true when it was deleted (the viewer then closes). */
  remove?: (item: EvidenceItem) => Promise<boolean>;
}>();
defineEmits<{ open: [index: number, list: EvidenceItem[]] }>();
const list = computed(() => [...(props.local ?? []), ...props.attachments]);
const nLocal = computed(() => props.local?.length ?? 0);
const viewing = ref<number | null>(null);
</script>

<template>
  <ul class="ev-grid photo-grid">
    <PhotoTile
      v-for="(item, i) in list" :key="item.id ?? item.url ?? i" :item="item" :pending="i < nLocal"
      @open="viewing = i; $emit('open', i, list)"
    />
  </ul>
  <PhotoViewer v-if="viewing !== null" :list="list" :start="viewing" :remove="remove" @close="viewing = null" />
</template>
