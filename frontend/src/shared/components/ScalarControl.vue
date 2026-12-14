<script setup lang="ts">
// One input for a scalar field type (also used for the cells of a rows table). The model is the control's text.
import { optionLabel, type FieldSpec } from '../fields';

const props = defineProps<{ spec: FieldSpec; name?: string; required?: boolean }>();
const model = defineModel<string>({ default: '' });
const name = props.name ?? props.spec.name;
</script>

<template>
  <select v-if="spec.type === 'boolean'" v-model="model" :name="name" :required="required">
    <option value="">—</option>
    <option value="true">Yes</option>
    <option value="false">No</option>
  </select>
  <select v-else-if="spec.type === 'enum'" v-model="model" :name="name" :required="required">
    <option value="">—</option>
    <option v-for="o in spec.options" :key="JSON.stringify(o)" :value="JSON.stringify(o)">{{ optionLabel(o, spec.optionLabels) }}</option>
  </select>
  <!-- Not v-model: Vue would turn a number input's value into a number, and the model here is always the text. -->
  <input
    v-else-if="spec.type === 'integer' || spec.type === 'number'" :value="model" :name="name" type="number" inputmode="decimal"
    :step="spec.type === 'integer' ? 1 : 'any'" :min="spec.min" :max="spec.max" :required="required"
    @input="model = ($event.target as HTMLInputElement).value"
  >
  <input v-else-if="spec.type === 'date'" v-model="model" :name="name" type="date" :required="required">
  <input v-else-if="spec.type === 'datetime'" v-model="model" :name="name" type="datetime-local" :required="required">
  <textarea v-else-if="spec.type === 'textarea'" v-model="model" :name="name" rows="3" :required="required" />
  <input v-else v-model="model" :name="name" type="text" :required="required" :minlength="spec.minLength" :pattern="spec.pattern">
</template>
