<script setup lang="ts">
// One setting of a step, drawn by its kind: an expression, a fixed choice, a yes/no, or named expressions.
import { computed, inject, ref } from 'vue';
import ExprField from './ExprField.vue';
import ExprMapEditor from './ExprMapEditor.vue';
import { CHOICE_LABELS, PROBLEMS, problemsAt, SETTING_EXAMPLES, SETTING_LABELS, type OpField, type StepCfg } from './mapping';

const props = defineProps<{ field: OpField; path: string }>();
const step = defineModel<StepCfg>({ required: true });
const all = inject(PROBLEMS, ref([]));

const name = props.field.name;
const label = SETTING_LABELS[name] ?? name;
const errors = computed(() => problemsAt(all.value, `${props.path}/${name}`));
const text = computed({
  get: () => (step.value[name] === undefined || step.value[name] === null ? '' : String(step.value[name])),
  set: (v: string) => { if (v === '') delete step.value[name]; else step.value[name] = v; },
});
const entries = computed({
  get: () => (step.value[name] ?? {}) as Record<string, string>,
  set: (v: Record<string, string>) => { step.value[name] = v; },
});
const first = props.field.choices?.[0] ?? '';
const choice = computed({
  get: () => (step.value[name] as string | undefined) ?? first,
  set: (v: string) => { if (v === first) delete step.value[name]; else step.value[name] = v; },
});
</script>

<template>
  <div v-if="field.kind === 'map'" class="map-field">
    <span class="map-label">{{ label }}<span v-if="field.required" class="req" aria-hidden="true"> *</span></span>
    <ExprMapEditor v-model="entries" :path="`${path}/${name}`" :keys="field.keys ?? undefined" :add-label="field.keys ? 'Add field' : 'Add entry'" />
  </div>
  <label v-else-if="field.kind === 'choice'">{{ label }}
    <select v-model="choice">
      <option v-for="c in field.choices ?? []" :key="c" :value="c">{{ CHOICE_LABELS[c] ?? c }}</option>
    </select>
    <span v-for="e in errors" :key="e" class="error small">{{ e }}</span>
  </label>
  <label v-else-if="field.kind === 'boolean'" class="check">
    <input type="checkbox" :checked="step[name] !== false" @change="step[name] = ($event.target as HTMLInputElement).checked">
    <span>{{ label }}</span>
  </label>
  <label v-else-if="name === 'as'" class="expr-field">
    <span>{{ label }}</span>
    <input v-model="text" class="expr" type="text" spellcheck="false" placeholder="e.g. order">
    <span v-if="errors.length" class="error small">{{ errors.join(' ') }}</span>
    <span v-else class="muted small">Later steps and the result read this step's outcome by this name.</span>
  </label>
  <ExprField
    v-else v-model="text" :label="label" :path="`${path}/${name}`" :required="field.required"
    :placeholder="SETTING_EXAMPLES[name]" :hint="field.help ?? undefined"
  />
</template>
