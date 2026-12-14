<script setup lang="ts">
import { cap } from '@/shared/format';

defineProps<{ priority: string }>();
</script>

<template>
  <span class="chip prio" :class="`p-${priority}`">{{ cap(priority) }}</span>
</template>
