<script setup lang="ts">
// The payload choice of a webhook or action target: none (a CloudEvent) or a transform, with its JSON config.
import { computed } from 'vue';
import type { Answer } from '@/shared/api';
import { DOCS } from './config';

export type Transform = Answer<'/webhooks/transforms', 'get'>['items'][number];

const props = defineProps<{ transforms: Transform[]; noneLabel: string; noneText: string; actsOn?: boolean; error?: string; uid?: string }>();
const key = defineModel<string>('transform', { required: true });
const config = defineModel<string>('config', { required: true });

const chosen = computed(() => props.transforms.find((t) => t.key === key.value) ?? null);
const text = computed(() => {
  const t = chosen.value;
  if (!t) return props.noneText;
  return props.actsOn && t.eventTypes.length ? `${t.description} Acts on: ${t.eventTypes.join(', ')}. Other events are skipped, not sent.` : t.description;
});
const isTemplate = computed(() => key.value === 'template.v1');
</script>

<template>
  <div>
    <label>Payload
      <select v-model="key" name="transform">
        <option value="">{{ noneLabel }}</option>
        <option v-for="t in transforms" :key="t.key" :value="t.key">{{ t.name }} ({{ t.key }})</option>
      </select>
    </label>
    <p v-if="!isTemplate" class="muted small transform-desc">{{ text }}</p>
    <label v-if="chosen">{{ isTemplate ? 'Template (JSON)' : 'Transform config (JSON)' }}
      <textarea
        v-model="config" name="transformConfig" :rows="isTemplate ? 10 : 4" spellcheck="false" placeholder="{}"
        :aria-invalid="error ? 'true' : undefined" :aria-describedby="error && uid ? `${uid}-transformConfig-err` : undefined"
      />
      <span v-if="error" :id="uid ? `${uid}-transformConfig-err` : undefined" class="field-error">{{ error }}</span>
    </label>
    <p v-if="isTemplate" class="muted small transform-desc">
      Texts may use <code v-pre>{{ summary }}</code>, <code v-pre>{{ link }}</code>, <code v-pre>{{ job.number }}</code> and more, with filters like <code v-pre>| upper</code>.
      <a :href="`${DOCS}operations.md#write-payload-templates`" target="_blank" rel="noopener">The Operations guide lists them all</a>.
    </p>
  </div>
</template>
