<script setup lang="ts">
// A modal dialog on the native <dialog> element (focus trap, Escape and the backdrop come for free).
// `open` is controlled by the parent; `close` is emitted when it is dismissed (Escape or a method="dialog" button).
import { nextTick, onMounted, ref, useId, watch } from 'vue';

const props = defineProps<{
  open: boolean;
  title: string;
  /** Runs before Escape closes the dialog; resolve false to keep it open (a form with unsaved changes asks first). */
  guard?: () => Promise<boolean>;
}>();
const emit = defineEmits<{ close: [] }>();
const el = ref<HTMLDialogElement | null>(null);
const titleId = useId();

function sync() {
  const d = el.value;
  if (!d) return;
  if (props.open && !d.open) d.showModal();
  else if (!props.open && d.open) d.close();
}
function onCancel(e: Event) {
  if (!props.guard) return;
  e.preventDefault();
  void props.guard().then((ok) => { if (ok) el.value?.close(); });
}
onMounted(sync);
watch(() => props.open, () => nextTick(sync));
</script>

<template>
  <dialog ref="el" :aria-labelledby="titleId" @cancel="onCancel" @close="emit('close')">
    <h2 :id="titleId" class="dialog-title">{{ title }}</h2>
    <slot />
  </dialog>
</template>

<style scoped>
.dialog-title { margin-bottom: 8px; font-size: 16px; }
</style>
