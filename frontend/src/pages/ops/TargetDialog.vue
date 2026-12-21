<script setup lang="ts">
// Add an action target, set up a key a workflow already uses (target = { key }), or edit one.
import { computed, reactive, ref, useId } from 'vue';
import { api, type Answer } from '@/shared/api';
import AppDialog from '@/shared/components/AppDialog.vue';
import { parseConfig } from './config';
import { apiErrors, checkDestination, checkKey, fieldAttrs, KEY_RULE, useErrors, type Errors } from './formErrors';
import CredentialsFields from './CredentialsFields.vue';
import { applyPreset, authBody, authPreview, checkCredentials, credentialHeaderError, fromSaved, useCredentials } from './credentials';
import type { Target } from './TargetsTab.vue';
import TransformFields, { type Transform } from './TransformFields.vue';
import PayloadPreview from './PayloadPreview.vue';
import PresetPicker, { type Preset } from './PresetPicker.vue';

const props = defineProps<{ target: Partial<Target> | null; transforms: Transform[]; presets: Preset[]; taken?: string[] }>();
const emit = defineEmits<{ cancel: []; saved: [out: Answer<'/action-targets/{key}', 'put'>] }>();

const t = props.target;
const existing = !!t?.url;
const uid = useId();
const form = reactive({
  key: t?.key ?? '',
  name: t?.name ?? '',
  url: t?.url ?? '',
  transform: t?.transform ?? '',
  config: t?.transform ? JSON.stringify(t.transformConfig ?? {}, null, 2) : '',
});
const busy = ref(false);
const formEl = ref<HTMLFormElement | null>(null);
const preset = ref<Preset | null>(null);
const saved = (existing && t?.auth) || null;
const cred = useCredentials();
fromSaved(cred, saved);
const { errors, state, set, focusFirst, recheck } = useErrors();

function usePreset(p: Preset) {
  preset.value = p;
  if (!form.name.trim()) form.name = p.name;
  if (p.url && !form.url.trim()) form.url = p.url;
  form.transform = p.transform;
  form.config = JSON.stringify(p.transformConfig, null, 2);
  applyPreset(cred, p.credentials);
}
const urlWarning = computed(() => {
  const p = preset.value;
  const u = form.url.trim();
  return p?.urlPrefix && u && !u.startsWith(p.urlPrefix) ? `${p.name} webhook URLs start with ${p.urlPrefix}` : '';
});
const previewBody = () => ({
  url: form.url.trim(), targetKey: form.key.trim() || 'target', transform: form.transform || null,
  transformConfig: form.transform ? parseConfig(form.config, 'Transform config') : {},
  auth: authPreview(cred, saved, form.url),
});

function check(): Errors {
  const k = form.key.trim();
  let config = '';
  try { if (form.transform) config = credentialHeaderError(parseConfig(form.config, 'The config')); } catch (err) { config = `${(err as Error).message}.`; }
  return {
    key: t?.key ? '' : checkKey(k) || (props.taken?.includes(k) ? `The key "${k}" is already set up. Edit that target instead.` : ''),
    name: form.name.trim() ? '' : 'Enter a name people will recognise, such as Billing system.',
    url: checkDestination(form.url),
    transformConfig: config,
    ...checkCredentials(cred, saved, preset.value?.credentials ?? null, form.url),
  };
}

async function save() {
  set(check());
  if (focusFirst(formEl.value)) return;
  busy.value = true;
  try {
    const k = form.key.trim();
    const body = { name: form.name.trim(), url: form.url.trim(), transform: form.transform || null, transformConfig: form.transform ? parseConfig(form.config, 'Transform config') : {}, auth: authBody(cred, saved, form.url) };
    emit('saved', (await api.put('/action-targets/{key}', { path: { key: k }, body })).data);
  } catch (err) {
    const out = apiErrors(err, { '/name': 'Name', '/url': 'URL', '/key': 'Key', '/transformConfig': 'Config' });
    set(out.fields, out.other);
    focusFirst(formEl.value);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <AppDialog class="ops-dialog wide" open :title="existing ? `Edit ${t?.name}` : t?.key ? `Set up ${t.key}` : 'Add action target'" @close="emit('cancel')">
    <form ref="formEl" class="ops-form" novalidate @submit.prevent="save" @focusout="recheck($event, check)">
      <PresetPicker v-if="!existing" :presets="presets" @pick="usePreset" />
      <div class="form-row">
        <label>Key (what workflows name)
          <input v-model="form.key" v-bind="fieldAttrs(errors, uid, 'key', !t?.key)" :readonly="!!t?.key" spellcheck="false" autocomplete="off" placeholder="billing">
          <span v-if="errors.key" :id="`${uid}-key-err`" class="field-error">{{ errors.key }}</span>
          <span v-else-if="!t?.key" :id="`${uid}-key-hint`" class="field-hint">{{ KEY_RULE }} Workflow "Send to…" and "Notify people" actions name it.</span>
        </label>
        <label>Name
          <input v-model="form.name" v-bind="fieldAttrs(errors, uid, 'name')" autocomplete="off" placeholder="e.g. Billing system">
          <span v-if="errors.name" :id="`${uid}-name-err`" class="field-error">{{ errors.name }}</span>
        </label>
      </div>
      <label>URL, or mailto: addresses for email
        <input
          v-model="form.url" v-bind="fieldAttrs(errors, uid, 'url', !!preset)" type="url" inputmode="url" spellcheck="false" autocomplete="off"
          :placeholder="preset?.urlHint ?? 'https://billing.example.com/fieldline'"
        >
        <span v-if="errors.url" :id="`${uid}-url-err`" class="field-error">{{ errors.url }}</span>
        <span v-else-if="preset" :id="`${uid}-url-hint`" class="field-hint">{{ urlWarning || preset.description }}</span>
      </label>
      <CredentialsFields :state="cred" :saved="saved" :need="preset?.credentials ?? null" :errors="errors" :uid="uid" :url="form.url" />
      <TransformFields
        v-model:transform="form.transform" v-model:config="form.config" :transforms="transforms" :error="errors.transformConfig" :uid="uid"
        none-label="None: send the job.sent / job.notified event as a CloudEvent" none-text="The receiver gets the workflow event itself."
      />
      <PayloadPreview :build="previewBody" />
      <p class="error-summary" role="alert">{{ state.summary }}</p>
      <menu class="actions">
        <button type="button" @click="emit('cancel')">Cancel</button>
        <button type="submit" class="primary" :disabled="busy">{{ existing ? 'Save changes' : 'Add target' }}</button>
      </menu>
    </form>
  </AppDialog>
</template>
