<script setup lang="ts">
import { nextTick, ref, watch } from 'vue';
import { dismissToast, toasts } from '../toast';

// Lift the toast above a sticky bottom bar or primary action on the page: any visible element marked data-bottom-bar.
const lift = ref(0);
watch(() => toasts[0]?.id, async (id) => {
  if (id === undefined) return;
  await nextTick();
  let top = window.innerHeight;
  for (const el of document.querySelectorAll<HTMLElement>('[data-bottom-bar]')) {
    const r = el.getBoundingClientRect();
    if (r.height > 0 && r.top < window.innerHeight && r.bottom > 0) top = Math.min(top, r.top);
  }
  lift.value = Math.max(0, window.innerHeight - top);
});
</script>

<template>
  <div id="toasts" class="toasts" aria-live="polite" :style="{ '--toast-lift': `${lift}px` }">
    <div
      v-for="t in toasts" :key="t.id" class="toast" :class="t.kind" :role="t.kind === 'err' ? 'alert' : 'status'"
      title="Tap to dismiss" @click="dismissToast(t.id)"
    >{{ t.message }}<button v-if="t.action" type="button" class="toast-action" @click.stop="t.action.run(); dismissToast(t.id)">{{ t.action.label }}</button></div>
  </div>
</template>
