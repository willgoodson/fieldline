<script setup lang="ts">
import { computed } from 'vue';
import { humanize } from '@/shared/format';

const props = defineProps<{ minutesLeft: number; paused: boolean; openHoldTypes: string[] }>();

const span = (mins: number) => {
  const a = Math.abs(mins);
  return a < 60 ? `${a} min` : a < 48 * 60 ? `${Math.round(a / 6) / 10} h` : `${Math.round(a / 144) / 10} d`;
};
const m = computed(() => props.minutesLeft);
</script>

<template>
  <span v-if="paused" class="due paused" :title="`On hold: ${openHoldTypes.map(humanize).join(', ')}`">on hold · {{ m < 0 ? `${span(m)} over` : `${span(m)} left` }}</span>
  <span v-else-if="m < 0" class="due overdue">{{ span(m) }} overdue</span>
  <span v-else class="due" :class="m < 60 ? 'soon' : 'ok'">{{ span(m) }} left</span>
</template>
