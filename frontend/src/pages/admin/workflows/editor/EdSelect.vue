<script setup lang="ts">
// A choice for one setting of an object the visual editor edits. A value that is no longer in the list is kept and flagged.
import { computed } from 'vue';

type Obj = Record<string, unknown>;
const props = defineProps<{ obj: Obj; prop: string; label?: string; options: [string, string][]; none?: string; hint?: string }>();
const emit = defineEmits<{ picked: [value: string] }>();

const cur = computed(() => props.obj[props.prop] as string | undefined);
const opts = computed(() => (cur.value !== undefined && !props.options.some(([v]) => v === cur.value) ? [...props.options, [cur.value, `${cur.value} (not set up)`] as [string, string]] : props.options));

function onChange(e: Event) {
  const v = (e.target as HTMLSelectElement).value;
  if (props.none === undefined && v === '') return;
  if (v === '') delete props.obj[props.prop];
  else props.obj[props.prop] = v;
  emit('picked', v);
}
</script>

<template>
  <label>{{ label }}
    <select :value="cur ?? ''" @change="onChange">
      <option v-if="none !== undefined || cur === undefined" value="">{{ none ?? '— choose —' }}</option>
      <option v-for="[v, l] in opts" :key="v" :value="v">{{ l }}</option>
    </select>
    <span v-if="hint" class="small muted">{{ hint }}</span>
  </label>
</template>
