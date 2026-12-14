<script setup lang="ts">
// Add or edit a job type: its name, workflow, default priority and the extra fields crews fill in (the field builder).
import { reactive, ref } from 'vue';
import { api } from '@/shared/api';
import AppDialog from '@/shared/components/AppDialog.vue';
import { describeError } from '@/shared/problem';
import type { JobType } from '@/shared/reference';
import FieldBuilder from '../fieldbuilder/FieldBuilder.vue';
import { keyFrom } from './keys';
import { lifecycle } from './lifecycle';
import type { WorkflowRow } from './types';

const props = defineProps<{ jobType: JobType | null; workflows: WorkflowRow[]; workflowKey: string | null }>();
const emit = defineEmits<{ cancel: []; saved: [name: string, isNew: boolean] }>();

type Priority = 'emergency' | 'high' | 'normal' | 'low';
const t = props.jobType;
const form = reactive({
  name: t?.name ?? '', key: t?.key ?? '', description: t?.description ?? '',
  workflowKey: t?.workflowKey ?? props.workflowKey ?? '', defaultPriority: (t?.defaultPriority ?? 'normal') as Priority,
});
const error = ref('');
const builder = ref<InstanceType<typeof FieldBuilder> | null>(null);
let keyEdited = !!t;
const markKey = () => { keyEdited = true; };
const onName = () => { if (!keyEdited) form.key = keyFrom(form.name); };
const workflows = props.workflows.filter((w) => lifecycle(w) === 'published' || w.key === t?.workflowKey);

async function save() {
  error.value = '';
  let schema: Record<string, unknown>;
  try { schema = (builder.value as NonNullable<typeof builder.value>).getValue().schema; } catch (err) { error.value = `Job fields: ${(err as Error).message}`; return; }
  const body = {
    name: form.name.trim(), description: form.description.trim() || undefined, workflowKey: form.workflowKey,
    defaultPriority: form.defaultPriority, customFieldSchema: schema,
  };
  try {
    if (t) await api.patch('/job-types/{key}', { path: { key: t.key }, body });
    else await api.post('/job-types', { body: { key: form.key.trim(), ...body } });
    emit('saved', body.name, !t);
  } catch (err) {
    error.value = describeError(err);
  }
}
</script>

<template>
  <AppDialog id="jt-dialog" class="jt-dialog wide" open :title="t ? `Edit ${t.name}` : 'Add job type'" @close="emit('cancel')">
    <form id="jt-form" @submit.prevent="save">
      <label>Name <input v-model="form.name" name="name" required @input="onName"></label>
      <label>Key <input v-model="form.key" name="key" required pattern="^[a-z][a-z0-9_]*$" :readonly="!!t" @input="markKey"></label>
      <label>Description <input v-model="form.description" name="description"></label>
      <div class="form-row">
        <label>Workflow <select v-model="form.workflowKey" name="workflowKey"><option v-for="w in workflows" :key="w.key" :value="w.key">{{ w.name }}</option></select></label>
        <label>Default priority
          <select v-model="form.defaultPriority" name="defaultPriority"><option>emergency</option><option>high</option><option>normal</option><option>low</option></select>
        </label>
      </div>
      <div class="jt-fields-head">
        <h4>Job fields</h4>
        <p class="muted small">Extra details dispatch and crews fill in on this kind of job. Workflow rules decide when a field must be filled in; "Required" here makes it required whenever the job is saved, so leave it off unless every job always has it.</p>
      </div>
      <!-- Job-type fields have no ui hints, so labels go in each property's title (fields.ts reads it). -->
      <div id="jt-fields"><FieldBuilder ref="builder" labels="title" :schema="t?.customFieldSchema ?? { type: 'object' }" /></div>
      <p id="jt-error" class="error" role="alert">{{ error }}</p>
      <menu class="actions">
        <button type="button" @click="emit('cancel')">Cancel</button>
        <button type="submit" class="primary">{{ t ? 'Save changes' : 'Add job type' }}</button>
      </menu>
    </form>
  </AppDialog>
</template>
