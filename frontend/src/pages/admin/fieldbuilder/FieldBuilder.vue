<script setup lang="ts">
// The field builder: edit a JSON Schema for job fields or a form as a list of fields, with a live preview and a JSON view.
// One place for both users: the job type dialog (labels in each property's `title`) and the Forms editor (labels in `ui`).
// Reading it back: `getValue()` returns { schema, ui } or throws an Error with a readable message.
import { computed, reactive, ref, shallowRef } from 'vue';
import FieldControl from '@/shared/components/FieldControl.vue';
import { fieldsFromSchema, rawFrom, type RawValue, type RawValues } from '@/shared/fields';
import { idOf } from '../identity';
import FieldCard from './FieldCard.vue';
import { newField, modelToSchema, problems, schemaToModel, type BField, type LabelMode, type Model, type Obj } from './fieldSchema';

const props = withDefaults(defineProps<{ labels?: LabelMode; schema?: unknown; ui?: unknown }>(), { labels: 'ui', schema: () => ({ type: 'object' }), ui: () => ({}) });
const emit = defineEmits<{ change: [] }>();

const withUi = props.labels === 'ui';
const model = ref<Model>(load(props.schema, props.ui));
const mode = ref<'fields' | 'json'>('fields');
const schemaText = ref('');
const uiText = ref('');
const jsonError = ref('');
const switchError = ref('');
const lastAdded = shallowRef<BField | null>(null);
const previewRaws = reactive<RawValues>({});

/** A model for a schema; every field already has a key of its own (editing the label never renames a saved key). */
function load(schema: unknown, ui: unknown): Model {
  const m = schemaToModel(schema, ui, { labels: props.labels });
  for (const f of m.fields) { f._keyTouched = true; for (const c of f.columns ?? []) c._keyTouched = true; }
  return m;
}

/** A field just added and not yet typed into: it isn't a problem until the person has had a chance to fill it in. */
const untouched = (f: BField) => f === lastAdded.value && !f.key && !f.label?.trim() && !f._keyTouched;
const issues = computed(() => problems(model.value.fields.filter((f) => !untouched(f))));
const specs = computed(() => {
  if (issues.value.length) return null;
  const { schema, ui } = modelToSchema({ ...model.value, fields: model.value.fields.filter((f) => !untouched(f)) });
  return fieldsFromSchema(schema, withUi ? ui : {});
});
const rawOf = (name: string, spec: NonNullable<typeof specs.value>[number]): RawValue => previewRaws[name] ?? rawFrom(spec, undefined);

function addField() {
  const f = newField('text', '');
  f._open = true;
  model.value.fields.push(f);
  // The reactive copy, so the card can tell it is the new one (and focus its Label box).
  lastAdded.value = model.value.fields[model.value.fields.length - 1]!;
  emit('change');
}

function setMode(next: 'fields' | 'json') {
  if (next === mode.value) return;
  switchError.value = '';
  if (next === 'json') {
    let v: { schema: Obj; ui: Obj };
    try { v = modelToSchema(model.value); } catch (err) { switchError.value = `Fix this before switching to JSON: ${(err as Error).message}`; return; }
    schemaText.value = JSON.stringify(v.schema, null, 2);
    uiText.value = JSON.stringify(v.ui, null, 2);
  } else {
    try { readJson(); } catch (err) { jsonError.value = (err as Error).message; return; }
  }
  mode.value = next;
  jsonError.value = '';
  if (next === 'fields') emit('change');
}

/** Parses the JSON view into the model. */
function readJson(): { schema: Obj; ui: Obj } {
  let s: Obj;
  let u: Obj = {};
  try { s = JSON.parse(schemaText.value || '{"type":"object"}') as Obj; } catch (err) { throw new Error(`JSON Schema: not valid JSON (${(err as Error).message})`); }
  if (!s || typeof s !== 'object' || Array.isArray(s) || s.type !== 'object') throw new Error('JSON Schema: must be an object with "type": "object"');
  if (withUi) {
    try { u = JSON.parse(uiText.value || '{}') as Obj; } catch (err) { throw new Error(`Display hints: not valid JSON (${(err as Error).message})`); }
    if (!u || typeof u !== 'object' || Array.isArray(u)) throw new Error('Display hints: must be a JSON object');
  }
  model.value = load(s, u);
  return { schema: s, ui: u };
}

defineExpose({
  /** { schema, ui }, or throws an Error with a readable message. */
  getValue(): { schema: Obj; ui: Obj } { return mode.value === 'json' ? readJson() : modelToSchema(model.value); },
  isJsonMode: () => mode.value === 'json',
});
</script>

<template>
  <div class="field-builder">
    <div class="mode-toggle" role="group" aria-label="Field editor view">
      <button type="button" :aria-pressed="mode === 'fields'" @click="setMode('fields')">Fields</button>
      <button type="button" :aria-pressed="mode === 'json'" @click="setMode('json')">JSON</button>
    </div>
    <div v-show="mode === 'fields'" class="fb-grid">
      <div class="fb-edit">
        <div class="fb-list">
          <FieldCard v-for="(f, i) in model.fields" :key="idOf(f)" :field="f" :fields="model.fields" :index="i" :focus-new="f === lastAdded" @change="emit('change')" />
          <p v-if="!model.fields.length" class="muted small fb-empty">No fields yet. Add one below.</p>
        </div>
        <div class="fb-add"><button type="button" class="small" @click="addField">Add field</button></div>
        <div class="fb-problems" role="status">
          <div v-for="p in issues" :key="p" class="bad">{{ p }}</div>
          <div v-if="switchError" class="bad">{{ switchError }}</div>
        </div>
      </div>
      <div class="fb-side">
        <h4>Preview</h4>
        <p class="muted small">What people filling it in will see.</p>
        <div class="fb-preview form-fields">
          <p v-if="!specs" class="muted small">Fix the problems on the left to see the preview.</p>
          <p v-else-if="!specs.length" class="muted small">No fields yet.</p>
          <template v-else>
            <FieldControl v-for="s in specs" :key="s.name" :spec="s" :model-value="rawOf(s.name, s)" @update:model-value="previewRaws[s.name] = $event" />
          </template>
        </div>
      </div>
    </div>
    <div v-show="mode === 'json'" class="fb-jsonview">
      <label>JSON Schema <textarea v-model="schemaText" class="fb-json" rows="16" spellcheck="false" aria-label="JSON Schema" @input="jsonError = ''; emit('change')" /></label>
      <label v-if="withUi">Display hints (ui: order, labels, widgets, optionLabels)
        <textarea v-model="uiText" class="fb-json" rows="6" spellcheck="false" aria-label="Display hints (ui)" @input="jsonError = ''; emit('change')" />
      </label>
      <p class="muted small">For advanced edits. Keywords the field view does not show are kept as they are.</p>
      <p class="error" role="alert">{{ jsonError }}</p>
    </div>
  </div>
</template>
