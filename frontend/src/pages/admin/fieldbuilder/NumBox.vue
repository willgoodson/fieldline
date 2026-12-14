<script setup lang="ts">
// A number box for an optional setting (empty = not set). It keeps its own text, so "1.0" does not turn into "1" while typing.
import { ref, watch } from 'vue';

const props = defineProps<{ modelValue: number | undefined; step?: number | 'any'; min?: number }>();
const emit = defineEmits<{ 'update:modelValue': [v: number | undefined] }>();
const text = ref(props.modelValue === undefined ? '' : String(props.modelValue));

watch(() => props.modelValue, (v) => { if (v !== (text.value === '' ? undefined : Number(text.value))) text.value = v === undefined ? '' : String(v); });
function onInput(e: Event) {
  text.value = (e.target as HTMLInputElement).value;
  emit('update:modelValue', text.value === '' ? undefined : Number(text.value));
}
</script>

<template>
  <input type="number" :step="step" :min="min" :value="text" @input="onInput">
</template>
