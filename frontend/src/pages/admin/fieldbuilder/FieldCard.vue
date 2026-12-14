<script setup lang="ts">
// One field of the builder: a summary line that opens its settings. Recursive: a table's columns are cards too.
import { nextTick, ref, watch } from 'vue';
import { idOf } from '../identity';
import NumBox from './NumBox.vue';
import { COLUMN_TYPES, FIELD_TYPES, autoLabel, changeType, keyFromLabel, newField, type BField, type FieldKind } from './fieldSchema';

const props = defineProps<{ field: BField; fields: BField[]; index: number; isColumn?: boolean; focusNew?: boolean }>();
const emit = defineEmits<{ change: [] }>();

const root = ref<HTMLElement | null>(null);
const what = props.isColumn ? 'column' : 'field';
const types = props.isColumn ? COLUMN_TYPES : FIELD_TYPES;
const typeLabel = (t: string) => FIELD_TYPES.find((x) => x.type === t)?.label ?? 'Advanced (JSON only)';

const lastColumn = ref<BField | null>(null);
// A field just added gets its label box focused.
watch(() => props.focusNew, (on) => { if (on) void nextTick(() => root.value?.querySelector<HTMLInputElement>('input[name="label"]')?.focus()); }, { immediate: true });

function move(d: number) {
  const j = props.index + d;
  if (j < 0 || j >= props.fields.length) return;
  const f = props.fields;
  [f[props.index], f[j]] = [f[j]!, f[props.index]!];
  emit('change');
}
function remove() { props.fields.splice(props.index, 1); emit('change'); }

function onLabel(e: Event) {
  const f = props.field;
  f.label = (e.target as HTMLInputElement).value;
  if (!f._keyTouched) f.key = keyFromLabel(f.label);
  emit('change');
}
function onKey(e: Event) {
  const f = props.field;
  f._keyTouched = true;
  f.key = (e.target as HTMLInputElement).value.trim();
  emit('change');
}
function onType(e: Event) {
  const next = changeType(props.field, (e.target as HTMLSelectElement).value as FieldKind);
  next._open = true;
  next._keyTouched = props.field._keyTouched;
  for (const c of next.columns ?? []) if (!props.field.columns?.includes(c)) c._open = true; // a new table's first column
  props.fields[props.index] = next;
  emit('change');
}

function addColumn() {
  const f = props.field;
  const c = newField('text', '');
  c._open = true;
  (f.columns ??= []).push(c);
  lastColumn.value = c;
  emit('change');
}
function addOption() { (props.field.options ??= []).push({ value: '', label: '' }); emit('change'); }
function removeOption(i: number) { props.field.options?.splice(i, 1); emit('change'); }
</script>

<template>
  <div ref="root" class="fb-card" :class="{ 'fb-col': isColumn }">
    <div class="fb-head">
      <button type="button" class="fb-toggle" :aria-expanded="!!field._open" @click="field._open = !field._open">
        <span class="fb-sum">
          <strong>{{ field.label?.trim() || (field.key ? autoLabel(field.key) : 'New field') }}</strong>
          <span class="muted small"> · {{ typeLabel(field.type) }}{{ field.key ? ` · ${field.key}` : '' }}</span>
          <span v-if="field.required" class="fb-req">required</span>
        </span>
      </button>
      <span class="fb-btns">
        <button type="button" class="small" :title="`Move ${what} up`" :aria-label="`Move ${what} up`" :disabled="index === 0" @click="move(-1)">↑</button>
        <button type="button" class="small" :title="`Move ${what} down`" :aria-label="`Move ${what} down`" :disabled="index === fields.length - 1" @click="move(1)">↓</button>
        <button type="button" class="small danger" @click="remove">Remove {{ what }}</button>
      </span>
    </div>
    <div v-show="field._open" class="fb-body">
      <div class="fb-row">
        <label>Label <input name="label" :value="field.label ?? ''" :placeholder="field.key ? autoLabel(field.key) : 'e.g. Loss (dB)'" autocomplete="off" @input="onLabel"></label>
        <label>Key <input name="key" :value="field.key" pattern="^[a-z][a-z0-9_]*$" spellcheck="false" autocomplete="off" @input="onKey"></label>
      </div>
      <div class="fb-row">
        <label>Type
          <select name="type" :value="field.type" @change="onType">
            <option v-for="t in types" :key="t.type" :value="t.type">{{ t.label }}</option>
            <option v-if="field.type === 'other'" value="other">Advanced (JSON only)</option>
          </select>
        </label>
        <label class="inline fb-check"><input v-model="field.required" type="checkbox" name="required" @change="emit('change')">Required</label>
      </div>
      <label v-if="!isColumn">Help text <input name="help" :value="field.help ?? ''" placeholder="Shown under the field" @input="field.help = ($event.target as HTMLInputElement).value; emit('change')"></label>
      <div v-if="field.type === 'number' || field.type === 'integer'" class="fb-row">
        <label>Minimum <NumBox v-model="field.min" :step="field.type === 'integer' ? 1 : 'any'" @update:model-value="emit('change')" /></label>
        <label>Maximum <NumBox v-model="field.max" :step="field.type === 'integer' ? 1 : 'any'" @update:model-value="emit('change')" /></label>
      </div>
      <div v-if="field.type === 'choice'" class="fb-sub">
        <div class="fb-sub-head">
          <h4>Options</h4>
          <select v-model="field.optionType" aria-label="Option values are" @change="emit('change')">
            <option value="string">Values are text</option><option value="number">Values are numbers</option><option value="integer">Values are whole numbers</option>
          </select>
        </div>
        <div class="fb-options">
          <div v-for="(o, i) in field.options" :key="i" class="fb-option">
            <input aria-label="Value" placeholder="Value (stored)" :value="o.value ?? ''" spellcheck="false" @input="o.value = ($event.target as HTMLInputElement).value; emit('change')">
            <input aria-label="Label" :placeholder="o.value !== '' ? autoLabel(String(o.value)) : 'Label (shown)'" :value="o.label ?? ''" @input="o.label = ($event.target as HTMLInputElement).value; emit('change')">
            <button type="button" class="small" aria-label="Remove option" title="Remove option" @click="removeOption(i)">✕</button>
          </div>
        </div>
        <button type="button" class="small" @click="addOption">+ Add option</button>
      </div>
      <template v-if="field.type === 'rows'">
        <label>Minimum rows <NumBox v-model="field.minItems" :min="0" :step="1" @update:model-value="emit('change')" /></label>
        <div class="fb-sub">
          <h4>Columns</h4>
          <div class="fb-cols">
            <FieldCard v-for="(c, i) in field.columns" :key="idOf(c)" :field="c" :fields="field.columns ?? []" :index="i" is-column :focus-new="c === lastColumn" @change="emit('change')" />
          </div>
          <button type="button" class="small" @click="addColumn">+ Add column</button>
        </div>
      </template>
      <p v-if="field.type === 'other'" class="muted small">This field uses JSON Schema the field view cannot edit. It is kept as it is; switch to JSON to change it, or pick a type above to replace it.</p>
    </div>
  </div>
</template>
