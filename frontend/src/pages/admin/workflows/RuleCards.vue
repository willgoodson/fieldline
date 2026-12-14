<script setup lang="ts">
// A workflow's transitions as plain rules: who may do each, what must be true first and what happens after.
import { humanize } from '@/shared/format';
import { actionText, guardText } from './text';
import type { Definition, Lookups } from './types';

const props = defineProps<{ def: Definition; selectedStage: string | null; lookups: Lookups }>();
const stageName = (k: string) => (k === '*' ? 'any open stage' : props.def.stages.find((s) => s.key === k)?.name ?? k);
const highlighted = (t: Definition['transitions'][number]) => !!props.selectedStage && (t.from.includes(props.selectedStage) || t.to === props.selectedStage);
</script>

<template>
  <div class="rules">
    <article v-if="def.onCreate?.length" class="rule">
      <header><h4>When a job is created</h4></header>
      <ul><li v-for="(a, i) in def.onCreate" :key="i">{{ actionText(a, lookups) }}</li></ul>
    </article>
    <article v-for="t in def.transitions" :key="t.key" class="rule" :class="{ highlight: highlighted(t) }" :data-key="t.key">
      <header>
        <h4>{{ t.name }}</h4>
        <span class="path">{{ t.from.map(stageName).join(', ') }} → {{ stageName(t.to) }} · {{ t.roles ? t.roles.map(humanize).join(', ') : 'any role' }}</span>
      </header>
      <template v-if="t.guards?.length"><div class="label">Allowed when</div><ul><li v-for="(g, i) in t.guards" :key="i">{{ guardText(g) }}</li></ul></template>
      <template v-if="t.actions?.length"><div class="label">Then</div><ul><li v-for="(a, i) in t.actions" :key="i">{{ actionText(a, lookups) }}</li></ul></template>
    </article>
  </div>
</template>
