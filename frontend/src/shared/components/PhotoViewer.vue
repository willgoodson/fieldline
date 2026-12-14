<script setup lang="ts">
// Full-screen viewer: previous/next buttons and arrow keys move, Escape closes, focus stays inside and returns to
// where it was. Images show full size; other files show a file chip with an "Open file" link.
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { extOf, isImage, itemLabel, urlFor, type EvidenceItem } from '../evidence';
import { cap, fmtBytes, fmtDateTime, humanize, typeLabel } from '../format';

const props = defineProps<{
  list: EvidenceItem[];
  start: number;
  /** Shows a delete button on the person's own photos; resolves true when it was deleted, which closes the viewer. */
  remove?: (item: EvidenceItem) => Promise<boolean>;
}>();
const emit = defineEmits<{ close: [] }>();
const i = ref(Math.min(Math.max(props.start, 0), props.list.length - 1));
const url = ref('');
const error = ref('');
const loading = ref(true);
const root = ref<HTMLElement | null>(null);
const closeBtn = ref<HTMLButtonElement | null>(null);
const returnFocus = document.activeElement as HTMLElement | null;
let token = 0;

const item = computed(() => props.list[i.value] as EvidenceItem);
const label = computed(() => itemLabel(item.value, 'File'));
const info = computed(() => [
  item.value.kind ? cap(humanize(item.value.kind)) : null,
  typeLabel(item.value.contentType) || null,
  item.value.sizeBytes !== undefined ? fmtBytes(item.value.sizeBytes) : null,
  item.value.capturedAt ? `taken ${fmtDateTime(item.value.capturedAt)}` : item.value.createdAt ? `added ${fmtDateTime(item.value.createdAt)}` : null,
  item.value.tags?.length ? item.value.tags.map(humanize).join(', ') : null,
  item.value.queued ? 'Saved on this phone, waiting for signal' : null,
].filter(Boolean).join(' · '));

async function show() {
  const mine = ++token;
  loading.value = true;
  error.value = '';
  url.value = '';
  try {
    const u = await urlFor(item.value);
    if (mine !== token) return;
    url.value = u;
  } catch (err) {
    if (mine === token) error.value = err instanceof Error && err.message ? err.message : 'Could not load this file.';
  } finally {
    if (mine === token) loading.value = false;
  }
}
async function removeCurrent() {
  if (props.remove && (await props.remove(item.value))) emit('close');
}
const go = (d: number) => { i.value = (i.value + d + props.list.length) % props.list.length; };
watch(i, show);

function onKey(e: KeyboardEvent) {
  if (e.key === 'Escape') { e.preventDefault(); emit('close'); }
  else if (e.key === 'ArrowLeft') go(-1);
  else if (e.key === 'ArrowRight') go(1);
  else if (e.key === 'Tab' && root.value) {
    // Keep focus inside the viewer.
    const f = [...root.value.querySelectorAll<HTMLElement>('button:not(:disabled), a[href]')].filter((x) => !x.hidden);
    const first = f[0];
    const last = f[f.length - 1];
    if (!first || !last) return;
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }
}

onMounted(() => {
  document.addEventListener('keydown', onKey, true);
  document.body.style.overflow = 'hidden';
  void nextTick(() => closeBtn.value?.focus());
  void show();
});
onBeforeUnmount(() => {
  document.removeEventListener('keydown', onKey, true);
  document.body.style.overflow = '';
  if (returnFocus && document.contains(returnFocus)) returnFocus.focus();
});
</script>

<template>
  <Teleport to="body">
    <div ref="root" class="ev-viewer" role="dialog" aria-modal="true" aria-labelledby="ev-viewer-title" tabindex="-1">
      <header>
        <span id="ev-viewer-title" class="ev-title">{{ label }}</span>
        <a v-if="url" :href="url" target="_blank" rel="noopener" :download="item.filename || undefined">{{ isImage(item) ? 'Open file' : 'Open or download' }}</a>
        <button ref="closeBtn" type="button" @click="emit('close')">Close viewer</button>
      </header>
      <div style="display: grid; grid-template-rows: 1fr auto; min-height: 0">
        <div class="ev-stage">
          <p v-if="loading" class="muted">Loading…</p>
          <p v-else-if="error" class="error">{{ error }}</p>
          <img v-else-if="isImage(item)" :src="url" :alt="label">
          <a v-else class="ev-chip" :href="url" target="_blank" rel="noopener"><strong>{{ extOf(item.filename).toUpperCase() }}</strong>{{ label }}</a>
        </div>
        <div class="ev-info">{{ info }}</div>
      </div>
      <footer>
        <button type="button" :disabled="list.length < 2" @click="go(-1)">‹ Previous</button>
        <button v-if="remove && item.mine" type="button" class="danger" @click="removeCurrent">{{ item.queued ? 'Remove from phone' : item.kind === 'photo' ? 'Delete photo' : 'Delete document' }}</button>
        <span class="muted">{{ i + 1 }} of {{ list.length }}</span>
        <button type="button" :disabled="list.length < 2" @click="go(1)">Next ›</button>
      </footer>
    </div>
  </Teleport>
</template>
