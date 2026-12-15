<script setup lang="ts">
// Add an action target, set up a key a workflow already uses (target = { key }), or edit one.
import { computed, reactive, ref } from 'vue';
import { api, type Answer } from '@/shared/api';
import AppDialog from '@/shared/components/AppDialog.vue';
import { describeError } from '@/shared/problem';
import { KEY_ERROR, KEY_PATTERN, parseConfig } from './config';
import type { Target } from './TargetsTab.vue';
import TransformFields, { type Transform } from './TransformFields.vue';
import PayloadPreview from './PayloadPreview.vue';
import PresetPicker, { type Preset } from './PresetPicker.vue';

const props = defineProps<{ target: Partial<Target> | null; transforms: Transform[]; presets: Preset[] }>();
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
const preset = ref<Preset | null>(null);

function usePreset(p: Preset) {
  preset.value = p;
  if (!form.name.trim()) form.name = p.name;
  form.transform = p.transform;
  form.config = JSON.stringify(p.transformConfig, null, 2);
}
const urlWarning = computed(() => {
  const p = preset.value;
  const u = form.url.trim();
  return p?.urlPrefix && u && !u.startsWith(p.urlPrefix) ? `${p.name} webhook URLs start with ${p.urlPrefix}` : '';
});
const previewBody = () => ({
  url: form.url.trim(), targetKey: form.key.trim() || 'target', transform: form.transform || null,
  transformConfig: form.transform ? parseConfig(form.config, 'Transform config') : {},
});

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
      <PresetPicker v-if="!existing" :presets="presets" @pick="usePreset" />
      <div class="form-row">
        <label>Key (what workflows name)
          <input v-model="form.key" name="key" required pattern="^[a-z][a-z0-9_\-]*$" :readonly="!!t?.key" spellcheck="false" placeholder="billing">
        </label>
        <label>Name <input v-model="form.name" name="name" required placeholder="e.g. Billing system"></label>
      </div>
      <label>URL, or mailto: addresses for email <input v-model="form.url" name="url" type="url" required :placeholder="preset?.urlHint ?? 'https://billing.example.com/fieldline'" aria-describedby="url-hint"></label>
      <p v-if="preset" id="url-hint" class="muted small transform-desc">{{ urlWarning || preset.description }}</p>
      <TransformFields
        v-model:transform="form.transform" v-model:config="form.config" :transforms="transforms"
        none-label="None: send the job.sent / job.notified event as a CloudEvent" none-text="The receiver gets the workflow event itself."
      />
      <PayloadPreview :build="previewBody" />
      <p class="error" role="alert">{{ error }}</p>
      <menu class="actions">
        <button type="button" @click="emit('cancel')">Cancel</button>
        <button type="submit" class="primary" :disabled="busy">{{ existing ? 'Save changes' : 'Add target' }}</button>
      </menu>
    </form>
  </AppDialog>
</template>
