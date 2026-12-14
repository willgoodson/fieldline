<script setup lang="ts">
import { computed } from 'vue';
import { slaInfo } from './util';

const props = defineProps<{ job: { stage: { slaDueAt: string | null; category: string }; onHold: boolean } }>();
const info = computed(() => slaInfo(props.job));
</script>

<template>
  <span v-if="info" class="chip sla" :class="info.cls" :title="`SLA due ${new Date(info.due).toLocaleString()}${job.onHold ? ' (clock paused while on hold)' : ''}`">{{ info.text }}</span>
  <span v-else class="muted-2">—</span>
</template>
