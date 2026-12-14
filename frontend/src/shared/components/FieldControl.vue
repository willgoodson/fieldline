<script setup lang="ts">
// The label and control for one field of a typed form (a step's missing fields, "Edit details", form answers).
import type { FieldSpec, RawValue } from '../fields';
import ScalarControl from './ScalarControl.vue';

const props = defineProps<{ spec: FieldSpec }>();
const model = defineModel<RawValue>({ required: true });

const text = {
  get: () => (typeof model.value === 'string' ? model.value : ''),
  set: (v: string) => { model.value = v; },
};
const rows = () => (Array.isArray(model.value) ? model.value : []);

function addRow() {
  const row = Object.fromEntries((props.spec.columns ?? []).map((c) => [c.name, c.name === 'fiber' ? String(rows().length + 1) : '']));
  model.value = [...rows(), row];
}
const removeRow = (i: number) => { model.value = rows().filter((_, j) => j !== i); };
const setCell = (i: number, col: string, v: string) => { model.value = rows().map((r, j) => (j === i ? { ...r, [col]: v } : r)); };
</script>

<template>
  <div v-if="spec.type === 'rows'" class="field">
    <span>{{ spec.label }}<span v-if="spec.required" class="req" title="Required"> *</span></span>
    <div class="rows-field" :data-rows="spec.name">
      <table>
        <thead><tr><th v-for="c in spec.columns" :key="c.name">{{ c.label }}</th><th /></tr></thead>
        <tbody>
          <tr v-for="(row, i) in rows()" :key="i">
            <td v-for="c in spec.columns" :key="c.name">
              <ScalarControl :spec="c" :name="`${spec.name}[].${c.name}`" :model-value="row[c.name] ?? ''" @update:model-value="setCell(i, c.name, $event)" />
            </td>
            <td><button type="button" class="small" aria-label="Remove row" @click="removeRow(i)">✕</button></td>
          </tr>
        </tbody>
      </table>
      <button type="button" class="small" @click="addRow">+ Add row</button>
    </div>
  </div>
  <label v-else-if="spec.type === 'list'">
    <span>{{ spec.label }}<span v-if="spec.required" class="req" title="Required"> *</span></span>
    <input :name="spec.name" type="text" placeholder="Separate with commas" :required="spec.required" :value="text.get()" @input="text.set(($event.target as HTMLInputElement).value)">
  </label>
  <label v-else-if="spec.type === 'json'">
    <span>{{ spec.label }}<span v-if="spec.required" class="req" title="Required"> *</span></span>
    <textarea :name="spec.name" rows="4" :required="spec.required" spellcheck="false" :value="text.get()" @input="text.set(($event.target as HTMLTextAreaElement).value)" />
  </label>
  <label v-else>
    <span>{{ spec.label }}<span v-if="spec.required" class="req" title="Required"> *</span></span>
    <ScalarControl :spec="spec" :required="spec.required" :model-value="text.get()" @update:model-value="text.set($event)" />
    <span v-if="spec.help" class="muted small">{{ spec.help }}</span>
  </label>
</template>
