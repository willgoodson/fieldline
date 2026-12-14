<script setup lang="ts">
// Add or edit an outbound webhook subscription. A new one answers with its signing secret (shown once by the parent).
import { reactive, ref, watch } from 'vue';
import { api, type Answer } from '@/shared/api';
import AppDialog from '@/shared/components/AppDialog.vue';
import { describeError } from '@/shared/problem';
import { parseConfig } from './config';
import EventPicker from './EventPicker.vue';
import { parseEventTypes } from './eventTypes';
import TransformFields, { type Transform } from './TransformFields.vue';

type Sub = Answer<'/webhooks', 'get'>['items'][number];

const props = defineProps<{ sub: Sub | null; transforms: Transform[] }>();
const emit = defineEmits<{ cancel: []; saved: [created: Answer<'/webhooks', 'post'> | null] }>();

const sub = props.sub;
const form = reactive({
  name: sub?.name ?? '',
  url: sub?.url ?? '',
  events: (sub?.eventTypes ?? []).join(', '),
  transform: sub?.transform ?? '',
  config: sub?.transform ? JSON.stringify(sub.transformConfig ?? {}, null, 2) : '',
});
const error = ref('');
const busy = ref(false);

// A transform names the events it acts on: start from those when nothing is picked yet.
watch(() => form.transform, (key) => {
  const t = props.transforms.find((x) => x.key === key);
  if (t && !form.events.trim()) form.events = t.eventTypes.join(', ');
});

async function save() {
  error.value = '';
  busy.value = true;
  try {
    const body = {
      name: form.name.trim(),
      url: form.url.trim(),
      eventTypes: parseEventTypes(form.events),
      transform: form.transform || null,
      transformConfig: form.transform ? parseConfig(form.config, 'Transform config') : {},
    };
    if (!body.eventTypes.length) throw new Error('Event types: pick at least one.');
    if (sub) {
      await api.patch('/webhooks/{id}', { path: { id: sub.id }, body });
      emit('saved', null);
    } else {
      emit('saved', (await api.post('/webhooks', { body })).data);
    }
  } catch (err) {
    error.value = describeError(err);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <AppDialog class="ops-dialog wide" open :title="sub ? `Edit ${sub.name}` : 'Add webhook subscription'" @close="emit('cancel')">
    <form class="ops-form" @submit.prevent="save">
      <p v-if="!sub" class="muted small">Fieldline will POST matching events to this URL, signed with a secret shown once after saving.</p>
      <label>Name <input v-model="form.name" name="name" required placeholder="e.g. Billing system"></label>
      <label>URL <input v-model="form.url" name="url" type="url" required placeholder="https://receiver.example.com/hooks/fieldline"></label>
      <EventPicker v-model="form.events" />
      <TransformFields
        v-model:transform="form.transform" v-model:config="form.config" :transforms="transforms" acts-on
        none-label="None: send each event as a CloudEvent" none-text="Receivers get the event as a CloudEvent (JSON), the same shape as GET /events."
      />
      <p class="error" role="alert">{{ error }}</p>
      <menu class="actions">
        <button type="button" @click="emit('cancel')">Cancel</button>
        <button type="submit" class="primary" :disabled="busy">{{ sub ? 'Save changes' : 'Add subscription' }}</button>
      </menu>
    </form>
  </AppDialog>
</template>
