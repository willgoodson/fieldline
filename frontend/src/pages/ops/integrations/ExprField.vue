<script setup lang="ts">
// One mapping value: an expression such as data.orderId, "fixed text" or settings.jobTypes[data.orderType].
import { computed, inject, ref } from 'vue';
import { PROBLEMS, problemsAt } from './mapping';

const props = defineProps<{ label: string; path: string; placeholder?: string; hint?: string; required?: boolean }>();
const model = defineModel<string>({ default: '' });
const all = inject(PROBLEMS, ref([]));
const errors = computed(() => problemsAt(all.value, props.path));
const id = `x${Math.random().toString(36).slice(2, 9)}`;
</script>

<template>
  <label class="expr-field">
    <span>{{ label }}<span v-if="required" class="req" aria-hidden="true"> *</span></span>
    <input
      v-model="model" class="expr" type="text" spellcheck="false" autocomplete="off" :placeholder="placeholder ? `e.g. ${placeholder}` : ''"
      :aria-invalid="errors.length > 0" :aria-describedby="errors.length || hint ? id : undefined"
    >
    <span v-if="errors.length" :id="id" class="error small">{{ errors.join(' ') }}</span>
    <span v-else-if="hint" :id="id" class="muted small">{{ hint }}</span>
  </label>
</template>
