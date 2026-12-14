<script setup lang="ts">
// One setting of an object the visual editor edits: it writes straight to `obj[prop]` and drops the key when empty.
// The box keeps its own text (so "1." or "a," survive while typing); the parent keys it by what it edits.
import { ref } from 'vue';

type Obj = Record<string, unknown>;
const props = defineProps<{
  obj: Obj; prop: string; label: string; kind?: 'text' | 'area' | 'number' | 'int' | 'csv' | 'values';
  /** false: an empty box is stored as an empty string instead of removing the key */
  optional?: boolean; min?: number; hint?: string;
}>();

const csv = (v: unknown) => (Array.isArray(v) ? v.map(String).join(', ') : '');
const parseCsv = (s: string) => s.split(',').map((x) => x.trim()).filter(Boolean);
const parseValue = (x: string): string | number | boolean => (x === 'true' ? true : x === 'false' ? false : x !== '' && !Number.isNaN(Number(x)) ? Number(x) : x);

const cur = props.obj[props.prop];
const text = ref(props.kind === 'csv' || props.kind === 'values' ? csv(cur) : String(cur ?? ''));

function write(v: unknown) {
  const o = props.obj;
  if (props.optional !== false && (v === undefined || v === '' || (Array.isArray(v) && !v.length))) delete o[props.prop];
  else o[props.prop] = v;
}

function onInput(e: Event) {
  const t = (e.target as HTMLInputElement).value;
  text.value = t;
  if (props.kind === 'number' || props.kind === 'int') write(t === '' ? undefined : Number(t));
  else if (props.kind === 'csv') write(parseCsv(t));
  else if (props.kind === 'values') write(parseCsv(t).map(parseValue));
  else write(t);
}
</script>

<template>
  <label>{{ label }}
    <textarea v-if="kind === 'area'" rows="2" :value="text" @input="onInput" />
    <input v-else-if="kind === 'number' || kind === 'int'" type="number" :min="min" :step="kind === 'int' ? 1 : 'any'" :value="text" @input="onInput">
    <input v-else :value="text" @input="onInput">
    <span v-if="hint" class="small muted">{{ hint }}</span>
  </label>
</template>
