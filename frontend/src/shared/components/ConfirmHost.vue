<script setup lang="ts">
import { confirmState } from '../dialogs';
import AppDialog from './AppDialog.vue';

function finish(ok: boolean) {
  const resolve = confirmState.resolve;
  confirmState.resolve = null;
  confirmState.open = false;
  resolve?.(ok);
}
</script>

<template>
  <AppDialog :open="confirmState.open" :title="confirmState.options.title" @close="finish(false)">
    <p v-if="confirmState.options.message" class="confirm-message">{{ confirmState.options.message }}</p>
    <menu>
      <button type="button" @click="finish(false)">{{ confirmState.options.cancelLabel ?? 'Cancel' }}</button>
      <button type="button" class="primary" :class="{ danger: confirmState.options.danger }" @click="finish(true)">{{ confirmState.options.okLabel ?? 'OK' }}</button>
    </menu>
  </AppDialog>
</template>

<style scoped>
.confirm-message { margin: 0 0 14px; color: var(--ink-2); }
button.danger { background: var(--emergency); border-color: var(--emergency); color: var(--on-accent); }
button.danger:hover:not(:disabled) { background: var(--danger-ink); border-color: var(--danger-ink); }
</style>
