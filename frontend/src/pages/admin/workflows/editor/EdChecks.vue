<script setup lang="ts">
// A group of checkboxes over a list kept in an object's setting, in the order of the options (unknown values stay at the end).
const props = defineProps<{ options: [string, string][]; current: string[] }>();
const emit = defineEmits<{ update: [value: string[]] }>();

function toggle(v: string, on: boolean) {
  const set = new Set(props.current);
  if (on) set.add(v); else set.delete(v);
  emit('update', props.options.map(([x]) => x).filter((x) => set.has(x)).concat([...set].filter((x) => !props.options.some(([o]) => o === x))));
}
</script>

<template>
  <div class="ve-checks">
    <label v-for="[v, l] in options" :key="v" class="inline ve-check"><input type="checkbox" :checked="current.includes(v)" @change="toggle(v, ($event.target as HTMLInputElement).checked)">{{ l }}</label>
  </div>
</template>
