<script setup lang="ts">
// Add an inbound integration (name, key and what to start from), or rename one. The mapping itself is edited on the
// integration's Mapping tab. Saving a new one answers with its signing secret (shown once by the parent).
import { computed, reactive, ref, watch } from 'vue';
import { api, type Answer } from '@/shared/api';
import AppDialog from '@/shared/components/AppDialog.vue';
import { describeError } from '@/shared/problem';
import { KEY_ERROR, KEY_PATTERN } from './config';
import type { Preset } from './integrations/mapping';
import type { Integration } from './IntegrationsTab.vue';

type Saved = Answer<'/integrations/{key}', 'put'>;

const props = defineProps<{ integ: Integration | null; presets: Preset[]; taken: string[] }>();
const emit = defineEmits<{ cancel: []; saved: [out: Saved] }>();

const integ = props.integ;

// Template descriptions use Markdown-style `code`; show them as plain text.
const plain = (text: string) => text.replace(/`/g, '');
const form = reactive({ start: '', name: integ?.name ?? '', key: integ?.key ?? '' });
let keyTouched = !!integ;
const error = ref('');
const busy = ref(false);
const chosen = computed(() => props.presets.find((p) => p.key === form.start) ?? null);

// A template fills in the name and key until the person types their own.
watch(chosen, (p, before) => {
  if (integ) return;
  if (!form.name || form.name === before?.name) form.name = p?.name ?? '';
  if (!keyTouched) form.key = p && !props.taken.includes(p.key) ? p.key : '';
});

async function save() {
  error.value = '';
  busy.value = true;
  try {
    const k = form.key.trim();
    if (!KEY_PATTERN.test(k)) throw new Error(KEY_ERROR);
    if (!integ && props.taken.includes(k)) throw new Error(`Key: "${k}" is already used by another integration.`);
    const body = integ
      ? { adapter: integ.adapter, name: form.name.trim() }
      : { adapter: 'generic', name: form.name.trim(), config: (chosen.value?.config ?? { settings: {}, messages: [] }) as Record<string, unknown> };
    emit('saved', (await api.put('/integrations/{key}', { path: { key: k }, body })).data);
  } catch (err) {
    error.value = describeError(err);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <AppDialog class="ops-dialog wide" open :title="integ ? `Rename ${integ.name}` : 'Add inbound integration'" @close="emit('cancel')">
    <form class="ops-form" @submit.prevent="save">
      <p v-if="!integ" class="muted small">Another system posts signed messages here. Each message runs the steps you map for its type, through the integration's own service client, so every change is audited.</p>
      <fieldset v-if="!integ" class="adapter-list">
        <legend>Start from</legend>
        <label class="adapter-option">
          <input v-model="form.start" type="radio" name="start" value="">
          <span class="template-text"><strong>A blank mapping</strong><span class="muted small">Map your own message types to job steps.</span></span>
        </label>
        <label v-for="p in presets" :key="p.key" class="adapter-option">
          <input v-model="form.start" type="radio" name="start" :value="p.key">
          <span class="template-text">
            <strong>{{ p.name }}</strong><span class="muted small">{{ plain(p.description) }}</span>
            <span class="muted small template-types">Messages: <code v-for="m in p.messages" :key="m.type">{{ m.type }}</code></span>
          </span>
        </label>
      </fieldset>
      <div class="form-row">
        <label>Name <input v-model="form.name" name="name" required placeholder="e.g. CRM production"></label>
        <label>Key (part of the inbound URL)
          <input v-model="form.key" name="key" required pattern="^[a-z][a-z0-9_\-]*$" :readonly="!!integ" spellcheck="false" placeholder="crm" @input="keyTouched = true">
        </label>
      </div>
      <p v-if="!integ" class="muted small">You can change everything a template sets up afterwards, on the Mapping tab, and test messages before any arrive.</p>
      <p class="error" role="alert">{{ error }}</p>
      <menu class="actions">
        <button type="button" @click="emit('cancel')">Cancel</button>
        <button type="submit" class="primary" :disabled="busy">{{ integ ? 'Save name' : 'Add integration' }}</button>
      </menu>
    </form>
  </AppDialog>
</template>
