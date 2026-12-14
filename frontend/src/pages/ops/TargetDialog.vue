<script setup lang="ts">
// Add an action target, set up a key a workflow already uses (target = { key }), or edit one.
import { reactive, ref } from 'vue';
import { api, type Answer } from '@/shared/api';
import AppDialog from '@/shared/components/AppDialog.vue';
import { describeError } from '@/shared/problem';
import { KEY_ERROR, KEY_PATTERN, parseConfig } from './config';
import type { Target } from './TargetsTab.vue';
import TransformFields, { type Transform } from './TransformFields.vue';

const props = defineProps<{ target: Partial<Target> | null; transforms: Transform[] }>();
const emit = defineEmits<{ cancel: []; saved: [out: Answer<'/action-targets/{key}', 'put'>] }>();

const t = props.target;
const existing = !!t?.url;
const form = reactive({
  key: t?.key ?? '',
  name: t?.name ?? '',
  url: t?.url ?? '',
  transform: t?.transform ?? '',
  config: t?.transform ? JSON.stringify(t.transformConfig ?? {}, null, 2) : '',
});
const error = ref('');
const busy = ref(false);

async function save() {
  error.value = '';
  busy.value = true;
  try {
    const k = form.key.trim();
    if (!KEY_PATTERN.test(k)) throw new Error(KEY_ERROR);
    const body = { name: form.name.trim(), url: form.url.trim(), transform: form.transform || null, transformConfig: form.transform ? parseConfig(form.config, 'Transform config') : {} };
    if (!existing) {
      const current = (await api.get('/action-targets')).data.items;
      if (current.some((r) => r.key === k)) throw new Error(`Key: "${k}" is already set up. Edit it instead.`);
    }
    emit('saved', (await api.put('/action-targets/{key}', { path: { key: k }, body })).data);
  } catch (err) {
    error.value = describeError(err);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <AppDialog class="ops-dialog wide" open :title="existing ? `Edit ${t?.name}` : t?.key ? `Set up ${t.key}` : 'Add action target'" @close="emit('cancel')">
    <form class="ops-form" @submit.prevent="save">
      <div class="form-row">
        <label>Key (what workflows name)
          <input v-model="form.key" name="key" required pattern="^[a-z][a-z0-9_\-]*$" :readonly="!!t?.key" spellcheck="false" placeholder="billing">
        </label>
        <label>Name <input v-model="form.name" name="name" required placeholder="e.g. Billing system"></label>
      </div>
      <label>URL <input v-model="form.url" name="url" type="url" required placeholder="https://billing.example.com/fieldline"></label>
      <TransformFields
        v-model:transform="form.transform" v-model:config="form.config" :transforms="transforms"
        none-label="None: send the job.sent / job.notified event as a CloudEvent" none-text="The receiver gets the workflow event itself."
      />
      <p class="error" role="alert">{{ error }}</p>
      <menu class="actions">
        <button type="button" @click="emit('cancel')">Cancel</button>
        <button type="submit" class="primary" :disabled="busy">{{ existing ? 'Save changes' : 'Add target' }}</button>
      </menu>
    </form>
  </AppDialog>
</template>
