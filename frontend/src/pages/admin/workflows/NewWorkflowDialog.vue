<script setup lang="ts">
// New workflow: a name, a key and a starting point (blank, or a copy of another workflow).
import { reactive, ref } from 'vue';
import { api } from '@/shared/api';
import AppDialog from '@/shared/components/AppDialog.vue';
import { describeError } from '@/shared/problem';
import { keyFrom } from './keys';
import { asBody, type Definition, type WorkflowRow } from './types';

const props = defineProps<{ workflows: WorkflowRow[] }>();
const emit = defineEmits<{ cancel: []; created: [key: string, name: string] }>();

/** A minimal working workflow: new → in progress → done, plus cancel from anywhere. */
const blank = (): Definition => ({
  initialStage: 'new',
  stages: [
    { key: 'new', name: 'New', category: 'open' },
    { key: 'in_progress', name: 'In progress', category: 'active' },
    { key: 'done', name: 'Done', category: 'done' },
    { key: 'cancelled', name: 'Cancelled', category: 'cancelled' },
  ],
  transitions: [
    { key: 'start', name: 'Start work', from: ['new'], to: 'in_progress' },
    { key: 'complete', name: 'Complete', from: ['in_progress'], to: 'done' },
    { key: 'cancel', name: 'Cancel', from: ['*'], to: 'cancelled', guards: [{ type: 'requiredInput', fields: ['cancel_reason'] }] },
  ],
});



const form = reactive({ name: '', key: '', from: '' });
const error = ref('');
const busy = ref(false);
let keyEdited = false;
const markKey = () => { keyEdited = true; };
const onName = () => { if (!keyEdited) form.key = keyFrom(form.name); };

async function save() {
  error.value = '';
  const key = form.key.trim();
  if (props.workflows.some((w) => w.key === key)) { error.value = `A workflow with key '${key}' already exists.`; return; }
  busy.value = true;
  try {
    let definition = blank();
    if (form.from) {
      const src = props.workflows.find((w) => w.key === form.from);
      const v = src?.versions.filter((x) => x.status !== 'draft').at(-1);
      const row = v
        ? (await api.get('/workflows/{key}/versions/{version}', { path: { key: form.from, version: Number(v.version) } })).data
        : (await api.get('/workflows/{key}/draft', { path: { key: form.from } })).data;
      definition = row.definition as Definition;
    }
    await api.put('/workflows/{key}/draft', { path: { key }, body: { name: form.name.trim(), definition: asBody(definition) } });
    emit('created', key, form.name.trim());
  } catch (err) {
    error.value = describeError(err);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <AppDialog id="new-wf-dialog" class="wf-dialog" open title="Create workflow" @close="emit('cancel')">
    <form id="new-wf-form" @submit.prevent="save">
      <label>Name <input v-model="form.name" name="name" required placeholder="e.g. Pole inspection" @input="onName"></label>
      <label>Key <input v-model="form.key" name="key" required pattern="^[a-z][a-z0-9_]*$" placeholder="pole_inspection" @input="markKey"></label>
      <p class="muted small">The key is used by the API and job types. Lowercase letters, digits and underscores; it can't change later.</p>
      <label>Start from
        <select v-model="form.from" name="from">
          <option value="">Blank: New → In progress → Done</option>
          <option v-for="w in workflows" :key="w.key" :value="w.key">Copy of {{ w.name }}</option>
        </select>
      </label>
      <p id="new-wf-error" class="error" role="alert">{{ error }}</p>
      <menu>
        <button type="button" @click="emit('cancel')">Cancel</button>
        <button type="submit" class="primary" :disabled="busy">Create workflow</button>
      </menu>
    </form>
  </AppDialog>
</template>
