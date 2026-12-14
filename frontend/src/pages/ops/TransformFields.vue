<script setup lang="ts">
// The payload choice of a webhook or action target: none (a CloudEvent) or a transform, with its JSON config.
import { computed } from 'vue';
import type { Answer } from '@/shared/api';

export type Transform = Answer<'/webhooks/transforms', 'get'>['items'][number];

const props = defineProps<{ transforms: Transform[]; noneLabel: string; noneText: string; actsOn?: boolean }>();
const key = defineModel<string>('transform', { required: true });
const config = defineModel<string>('config', { required: true });

const chosen = computed(() => props.transforms.find((t) => t.key === key.value) ?? null);
const text = computed(() => {
  const t = chosen.value;
  if (!t) return props.noneText;
  return props.actsOn ? `${t.description} Acts on: ${t.eventTypes.join(', ')}. Other events are skipped, not sent.` : t.description;
});
</script>

<template>
  <div>
    <label>Payload
      <select v-model="key" name="transform">
        <option value="">{{ noneLabel }}</option>
        <option v-for="t in transforms" :key="t.key" :value="t.key">{{ t.name }} ({{ t.key }})</option>
      </select>
    </label>
    <p class="muted small transform-desc">{{ text }}</p>
    <label v-if="chosen">Transform config (JSON)<textarea v-model="config" name="transformConfig" rows="4" spellcheck="false" placeholder="{}" /></label>
  </div>
</template>
