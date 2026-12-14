<script setup lang="ts">
// Edit a form: a new form, or a new version of an existing one. Publishing posts it to /form-templates.
import { reactive, ref } from 'vue';
import { api } from '@/shared/api';
import { confirmDialog } from '@/shared/dialogs';
import { describeError } from '@/shared/problem';
import type { JobType } from '@/shared/reference';
import FieldBuilder from '../fieldbuilder/FieldBuilder.vue';
import { keyFromLabel } from '../fieldbuilder/fieldSchema';
import type { FormRow } from './FormsPane.vue';

const props = defineProps<{ form: FormRow | null; forms: FormRow[]; jobTypes: JobType[] }>();
const emit = defineEmits<{ cancel: []; published: [name: string, version: number] }>();

const f = props.form;
const v = reactive({ name: f?.name ?? '', key: f?.key ?? '', description: f?.description ?? '' });
const picked = ref<string[]>([...(f?.jobTypes ?? [])]);
const builder = ref<InstanceType<typeof FieldBuilder> | null>(null);
const error = ref('');
const busy = ref(false);
let keyEdited = !!f;
const markKey = () => { keyEdited = true; };
const onName = () => { if (!keyEdited) v.key = keyFromLabel(v.name); };

const sub = f
  ? `Publishing makes v${f.version + 1}. Submissions already made keep v${f.version}; phones pick up the new version on their next sync.${f.active ? '' : ' This form is retired: re-enable it from the list for crews to use it.'}`
  : 'Publishing makes version 1. Crews see it on their next sync.';

async function cancel() {
  if (await confirmDialog({ title: 'Discard this version?', message: 'Nothing has been published.', okLabel: 'Discard version', danger: true })) emit('cancel');
}

async function publish() {
  error.value = '';
  const name = v.name.trim(), key = v.key.trim();
  if (!name) { error.value = 'Give the form a name.'; return; }
  if (!/^[a-z][a-z0-9_]*$/.test(key)) { error.value = 'Key: start with a letter; use only a–z, 0–9 and _.'; return; }
  let value: ReturnType<NonNullable<typeof builder.value>['getValue']>;
  try { value = (builder.value as NonNullable<typeof builder.value>).getValue(); } catch (x) { error.value = (x as Error).message; return; }
  if (!Object.keys((value.schema as { properties?: object }).properties ?? {}).length) { error.value = 'Add at least one field.'; return; }
  if (!f && props.forms.some((x) => x.key === key)) { error.value = `Key: a form called "${key}" already exists. Use New version on it instead.`; return; }
  busy.value = true;
  try {
    const t = (await api.post('/form-templates', { body: { key, name, description: v.description.trim() || null, jobTypes: picked.value, schema: value.schema, ui: value.ui } })).data;
    emit('published', t.name, t.version);
  } catch (x) {
    error.value = describeError(x);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <form id="form-editor" class="cfg-editor" novalidate @submit.prevent="publish">
    <div class="cfg-head">
      <div>
        <h2 id="form-editor-title">{{ f ? `New version of ${f.name}` : 'New form' }}</h2>
        <p id="form-editor-sub" class="muted small">{{ sub }}</p>
      </div>
    </div>
    <div class="cfg-meta">
      <label>Name <input v-model="v.name" name="name" required placeholder="e.g. Pole inspection" @input="onName"></label>
      <label>Key <input v-model="v.key" name="key" required pattern="^[a-z][a-z0-9_]*$" spellcheck="false" placeholder="pole_inspection" :readonly="!!f" @input="markKey"></label>
      <label class="wide">Description <input v-model="v.description" name="description" placeholder="When crews fill it in"></label>
    </div>
    <fieldset class="jt-pick">
      <legend>Used on job types <span class="muted small">(none ticked: every job type)</span></legend>
      <div id="form-job-types" class="jt-pick-list">
        <label v-for="t in jobTypes" :key="t.key"><input v-model="picked" type="checkbox" :value="t.key">{{ t.name }}<span v-if="!t.active" class="muted small"> (switched off)</span></label>
      </div>
    </fieldset>
    <div id="form-builder"><FieldBuilder ref="builder" labels="ui" :schema="f?.schema ?? { type: 'object', additionalProperties: false, properties: {} }" :ui="f?.ui ?? {}" /></div>
    <p id="form-editor-error" class="error" role="alert">{{ error }}</p>
    <menu class="actions">
      <button id="form-editor-cancel" type="button" @click="cancel">Cancel</button>
      <button id="form-editor-publish" type="submit" class="primary" :disabled="busy">{{ f ? `Publish v${f.version + 1}` : 'Publish form' }}</button>
    </menu>
  </form>
</template>
