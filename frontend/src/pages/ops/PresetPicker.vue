<script setup lang="ts">
// "Start from a template": ready-made payloads for chat rooms, automation tools and email (GET /webhooks/presets).
// Picking one fills the form; everything stays editable.
import { computed, ref } from 'vue';
import type { Answer } from '@/shared/api';

export type Preset = Answer<'/webhooks/presets', 'get'>['items'][number];

const props = defineProps<{ presets: Preset[] }>();
const emit = defineEmits<{ pick: [preset: Preset] }>();

const GROUPS: [string, string][] = [['chat', 'Chat rooms'], ['automation', 'Automation tools'], ['email', 'Email']];
const groups = computed(() => GROUPS.map(([key, label]) => ({ key, label, items: props.presets.filter((p) => p.category === key) })).filter((g) => g.items.length));
const chosen = ref('');

function pick() {
  const p = props.presets.find((x) => x.key === chosen.value);
  if (p) emit('pick', p);
}
</script>

<template>
  <label v-if="presets.length">Start from a template (optional)
    <select v-model="chosen" name="preset" @change="pick">
      <option value="">Blank: set it up myself</option>
      <optgroup v-for="g in groups" :key="g.key" :label="g.label">
        <option v-for="p in g.items" :key="p.key" :value="p.key">{{ p.name }}</option>
      </optgroup>
    </select>
  </label>
</template>
