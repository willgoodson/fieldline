<script setup lang="ts">
import { toasts } from '../toast';
</script>

<template>
  <div id="toasts" class="toasts" aria-live="polite">
    <div v-for="t in toasts" :key="t.id" class="toast" :class="t.kind" role="status">{{ t.message }}</div>
  </div>
</template>
