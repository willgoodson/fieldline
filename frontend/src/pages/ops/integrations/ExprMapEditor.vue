<script setup lang="ts">
// Named expressions: job fields to set, or the result a message records. `keys` limits the names (job fields).
import { computed, inject, ref } from 'vue';
import { PROBLEMS, problemsAt, SETTING_EXAMPLES } from './mapping';

const props = defineProps<{ path: string; keys?: string[]; addLabel: string; nameLabel?: string }>();
const model = defineModel<Record<string, string>>({ required: true });
const all = inject(PROBLEMS, ref([]));

const names = computed(() => Object.keys(model.value ?? {}));
const free = computed(() => (props.keys ?? []).filter((k) => !names.value.includes(k)));
const newName = ref('');

function add() {
  const name = newName.value.trim();
  if (!name || names.value.includes(name)) return;
  model.value = { ...model.value, [name]: '' };
  newName.value = '';
}
function rename(from: string, to: string) {
  if (!to || to === from || names.value.includes(to)) return;
  model.value = Object.fromEntries(Object.entries(model.value).map(([k, v]) => [k === from ? to : k, v]));
}
function remove(k: string) {
  const next = { ...model.value };
  delete next[k];
  model.value = next;
}
const errorsFor = (k: string) => problemsAt(all.value, `${props.path}/${k}`);
</script>

<template>
  <div class="expr-map">
    <div v-for="k in names" :key="k" class="expr-row">
      <input
        v-if="!keys" class="expr-name" type="text" :value="k" spellcheck="false" :aria-label="`${nameLabel ?? 'Name'}`"
        @change="rename(k, ($event.target as HTMLInputElement).value.trim())"
      >
      <span v-else class="expr-name fixed">{{ k }}</span>
      <input
        v-model="model[k]" class="expr" type="text" spellcheck="false" :aria-label="`Value of ${k}`" :placeholder="`e.g. ${SETTING_EXAMPLES[k] ?? `data.${k}`}`"
        :aria-invalid="errorsFor(k).length > 0"
      >
      <button type="button" class="small" :aria-label="`Remove ${k}`" @click="remove(k)">Remove</button>
      <span v-if="errorsFor(k).length" class="error small expr-row-error">{{ errorsFor(k).join(' ') }}</span>
    </div>
    <div class="expr-add">
      <select v-if="keys" v-model="newName" :aria-label="addLabel" :disabled="!free.length">
        <option value="">{{ free.length ? 'Choose a field…' : 'Every field is set' }}</option>
        <option v-for="k in free" :key="k" :value="k">{{ k }}</option>
      </select>
      <input v-else v-model="newName" type="text" spellcheck="false" :aria-label="addLabel" :placeholder="nameLabel ?? 'name'" @keydown.enter.prevent="add">
      <button type="button" class="small" :disabled="!newName.trim()" @click="add">{{ addLabel }}</button>
    </div>
    <p v-for="e in problemsAt(all, path)" :key="e" class="error small">{{ e }}</p>
  </div>
</template>
