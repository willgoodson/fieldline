<script setup lang="ts">
import { nextTick, ref, watch } from 'vue';
import RuleCards from './RuleCards.vue';
import type { Definition, Lookups } from './types';
import WorkflowDiagram from './WorkflowDiagram.vue';

const props = defineProps<{ def: Definition | null; lookups: Lookups }>();
const selected = ref<string | null>(null);
const root = ref<HTMLElement | null>(null);

watch(() => props.def, () => { selected.value = null; });
async function pick(key: string) {
  selected.value = key;
  await nextTick();
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
  root.value?.querySelector('.rule.highlight')?.scrollIntoView({ behavior: still ? 'auto' : 'smooth', block: 'nearest' });
}
</script>

<template>
  <div v-if="def" ref="root">
    <WorkflowDiagram id="diagram" :def="def" :selected="selected" @select="pick" />
    <div id="rules"><RuleCards :def="def" :selected-stage="selected" :lookups="lookups" /></div>
  </div>
</template>
