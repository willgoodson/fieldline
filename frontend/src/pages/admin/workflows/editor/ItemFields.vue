<script setup lang="ts">
// The settings of one guard or action, from its catalogue entry.
import { optionList, type FieldDef } from '../catalog';
import type { Item, Lookups } from '../types';
import EdChecks from './EdChecks.vue';
import EdInput from './EdInput.vue';
import EdSelect from './EdSelect.vue';

const props = defineProps<{ item: Item; fields: FieldDef[]; lookups: Lookups }>();

const list = (name: string): string[] => ((props.item[name] as string[] | undefined) ?? []);
function setList(name: string, v: string[]) {
  if (v.length) props.item[name] = v; else delete props.item[name];
}
</script>

<template>
  <template v-for="f in fields" :key="f.name">
    <EdInput v-if="f.kind === 'text'" :obj="item" :prop="f.name" :label="f.label" :optional="f.optional ?? !f.required" />
    <EdInput v-else-if="f.kind === 'textarea'" :obj="item" :prop="f.name" :label="f.label" kind="area" />
    <EdInput v-else-if="f.kind === 'number'" :obj="item" :prop="f.name" :label="f.label" kind="number" />
    <EdInput v-else-if="f.kind === 'int'" :obj="item" :prop="f.name" :label="f.label" kind="int" :min="f.min" />
    <EdInput v-else-if="f.kind === 'csv' || f.kind === 'values'" :obj="item" :prop="f.name" :label="f.label" :kind="f.kind" />
    <EdSelect v-else-if="f.kind === 'select'" :obj="item" :prop="f.name" :label="f.label" :options="optionList(f.options, lookups)" :none="f.required ? undefined : f.none" />
    <label v-else-if="f.kind === 'multi'">{{ f.label }}
      <EdChecks v-if="optionList(f.options, lookups).length" :options="optionList(f.options, lookups)" :current="list(f.name)" @update="setList(f.name, $event)" />
      <span v-else class="small muted">Nothing to choose from yet.</span>
    </label>
  </template>
</template>
