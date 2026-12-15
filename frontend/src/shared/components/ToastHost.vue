<script setup lang="ts">
import { dismissToast, toasts } from '../toast';
</script>

<template>
  <div id="toasts" class="toasts" aria-live="polite">
    <div
      v-for="t in toasts" :key="t.id" class="toast" :class="t.kind" :role="t.kind === 'err' ? 'alert' : 'status'"
      title="Tap to dismiss" @click="dismissToast(t.id)"
    >{{ t.message }}</div>
  </div>
</template>
