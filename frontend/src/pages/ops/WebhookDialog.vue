<script setup lang="ts">
// Add or edit an outbound webhook subscription. A new one answers with its signing secret (shown once by the parent).
import { computed, reactive, ref, useId, watch } from 'vue';
import { api, type Answer } from '@/shared/api';
import AppDialog from '@/shared/components/AppDialog.vue';
import { parseConfig } from './config';
import EventPicker from './EventPicker.vue';
import { apiErrors, checkDestination, fieldAttrs, useErrors, type Errors } from './formErrors';
import CredentialsFields from './CredentialsFields.vue';
import { applyPreset, authBody, authPreview, checkCredentials, credentialHeaderError, fromSaved, useCredentials } from './credentials';
import { parseEventTypes, readEventTypes } from './eventTypes';
import PayloadPreview from './PayloadPreview.vue';
import PresetPicker, { type Preset } from './PresetPicker.vue';
import TransformFields, { type Transform } from './TransformFields.vue';

type Sub = Answer<'/webhooks', 'get'>['items'][number];

const props = defineProps<{ sub: Sub | null; transforms: Transform[]; presets: Preset[] }>();
const emit = defineEmits<{ cancel: []; saved: [created: Answer<'/webhooks', 'post'> | null] }>();

const sub = props.sub;
const form = reactive({
  name: sub?.name ?? '',
  url: sub?.url ?? '',
  events: (sub?.eventTypes ?? []).join(', '),
  transform: sub?.transform ?? '',
  config: sub?.transform ? JSON.stringify(sub.transformConfig ?? {}, null, 2) : '',
});
const uid = useId();
const busy = ref(false);
const formEl = ref<HTMLFormElement | null>(null);
const { errors, state, set, focusFirst, recheck } = useErrors();
const preset = ref<Preset | null>(null);
const cred = useCredentials();
fromSaved(cred, sub?.auth ?? null);
const saved = sub?.auth ?? null;

// A preset fills the form; the URL is the receiver's own, so only its shape is hinted.
function usePreset(p: Preset) {
  preset.value = p;
  if (!form.name.trim()) form.name = p.name;
  if (!form.events.trim()) form.events = p.eventTypes.join(', ');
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
  url: form.url.trim(), eventTypes: readEventTypes(form.events).filter((t) => t), transform: form.transform || null,
  transformConfig: form.transform ? parseConfig(form.config, 'Transform config') : {},
  auth: authPreview(cred, saved, form.url),
});

// A transform names the events it acts on: start from those when nothing is picked yet.
watch(() => form.transform, (key) => {
  const t = props.transforms.find((x) => x.key === key);
  if (t && !form.events.trim()) form.events = t.eventTypes.join(', ');
});

function check(): Errors {
  let events = '';
  try { if (!parseEventTypes(form.events).length) events = 'Pick at least one event type, or type job.* for every job event.'; } catch (err) { events = (err as Error).message.replace(/^Event types: /, ''); }
  let config = '';
  try { if (form.transform) config = credentialHeaderError(parseConfig(form.config, 'The config')); } catch (err) { config = `${(err as Error).message}.`; }
  return {
    name: form.name.trim() ? '' : 'Enter a name people will recognise, such as Billing system.',
    url: checkDestination(form.url),
    eventTypes: events,
    transformConfig: config,
    ...checkCredentials(cred, saved, preset.value?.credentials ?? null, form.url),
  };
}

async function save() {
  set(check());
  if (focusFirst(formEl.value)) return;
  busy.value = true;
  try {
    const body = {
      name: form.name.trim(),
      url: form.url.trim(),
      eventTypes: parseEventTypes(form.events),
      transform: form.transform || null,
      transformConfig: form.transform ? parseConfig(form.config, 'Transform config') : {},
      auth: authBody(cred, saved, form.url),
    };
    if (sub) {
      await api.patch('/webhooks/{id}', { path: { id: sub.id }, body });
      emit('saved', null);
    } else {
      emit('saved', (await api.post('/webhooks', { body })).data);
    }
  } catch (err) {
    const out = apiErrors(err, { '/name': 'Name', '/url': 'URL', '/eventTypes': 'Event types', '/transformConfig': 'Config' });
    set(out.fields, out.other);
    focusFirst(formEl.value);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <AppDialog class="ops-dialog wide" open :title="sub ? `Edit ${sub.name}` : 'Add webhook subscription'" @close="emit('cancel')">
    <form ref="formEl" class="ops-form" novalidate @submit.prevent="save" @focusout="recheck($event, check)">
      <p v-if="!sub" class="muted small">Fieldline will POST matching events to this URL, signed with a secret shown once after saving.</p>
      <PresetPicker v-if="!sub" :presets="presets" @pick="usePreset" />
      <label>Name
        <input v-model="form.name" v-bind="fieldAttrs(errors, uid, 'name')" autocomplete="off" placeholder="e.g. Billing system">
        <span v-if="errors.name" :id="`${uid}-name-err`" class="field-error">{{ errors.name }}</span>
      </label>
      <label>URL, or mailto: addresses for email
        <input
          v-model="form.url" v-bind="fieldAttrs(errors, uid, 'url', !!preset)" type="url" inputmode="url" spellcheck="false" autocomplete="off"
          :placeholder="preset?.urlHint ?? 'https://receiver.example.com/hooks/fieldline'"
        >
        <span v-if="errors.url" :id="`${uid}-url-err`" class="field-error">{{ errors.url }}</span>
        <span v-else-if="preset" :id="`${uid}-url-hint`" class="field-hint">{{ urlWarning || preset.description }}</span>
      </label>
      <CredentialsFields :state="cred" :saved="saved" :need="preset?.credentials ?? null" :errors="errors" :uid="uid" :url="form.url" />
      <EventPicker v-model="form.events" :error="errors.eventTypes" :uid="uid" />
      <TransformFields
        v-model:transform="form.transform" v-model:config="form.config" :transforms="transforms" acts-on :error="errors.transformConfig" :uid="uid"
        none-label="None: send each event as a CloudEvent" none-text="Receivers get the event as a CloudEvent (JSON), the same shape as GET /events."
      />
      <PayloadPreview :build="previewBody" />
      <p class="error-summary" role="alert">{{ state.summary }}</p>
      <menu class="actions">
        <button type="button" @click="emit('cancel')">Cancel</button>
        <button type="submit" class="primary" :disabled="busy">{{ sub ? 'Save changes' : 'Add subscription' }}</button>
      </menu>
    </form>
  </AppDialog>
</template>
