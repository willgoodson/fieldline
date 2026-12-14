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
  <AppDialog class="sm" :open="confirmState.open" :title="confirmState.options.title" @close="finish(false)">
    <p v-if="confirmState.options.message" class="confirm-message">{{ confirmState.options.message }}</p>
    <menu>
      <button type="button" @click="finish(false)">{{ confirmState.options.cancelLabel ?? 'Cancel' }}</button>
      <button type="button" class="primary" :class="{ danger: confirmState.options.danger }" @click="finish(true)">{{ confirmState.options.okLabel ?? 'Confirm' }}</button>
    </menu>
  </AppDialog>
</template>

<style scoped>
.confirm-message { margin: 0 0 14px; color: var(--ink-2); }
</style>
