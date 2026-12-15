<script setup lang="ts">
// Add an inbound integration (name, key and what to start from), or rename one. The mapping itself is edited on the
// integration's Mapping tab. Saving a new one answers with its signing secret (shown once by the parent).
import { computed, reactive, ref, useId, watch } from 'vue';
import { api, type Answer } from '@/shared/api';
import AppDialog from '@/shared/components/AppDialog.vue';
import { apiErrors, checkKey, fieldAttrs, keyFromName, KEY_RULE, useErrors, type Errors } from './formErrors';
import type { Preset } from './integrations/mapping';
import type { Integration } from './IntegrationsTab.vue';

type Saved = Answer<'/integrations/{key}', 'put'>;

const props = defineProps<{ integ: Integration | null; presets: Preset[]; taken: string[] }>();
const emit = defineEmits<{ cancel: []; saved: [out: Saved] }>();

const integ = props.integ;
const uid = useId();

// Template descriptions use Markdown-style `code`; show them as plain text.
const plain = (text: string) => text.replace(/`/g, '');
const form = reactive({ start: '', name: integ?.name ?? '', key: integ?.key ?? '' });
let keyTouched = !!integ;
const busy = ref(false);
const formEl = ref<HTMLFormElement | null>(null);
const { errors, state, set, focusFirst, recheck } = useErrors();
const chosen = computed(() => props.presets.find((p) => p.key === form.start) ?? null);

// A template fills in the name until the person types their own; the key follows the name until it is edited.
watch(chosen, (p, before) => {
  if (integ) return;
  if (!form.name || form.name === before?.name) form.name = p?.name ?? '';
});
watch(() => form.name, (name) => { if (!keyTouched) form.key = keyFromName(name, props.taken); });

function check(): Errors {
  const k = form.key.trim();
  return {
    name: form.name.trim() ? '' : 'Enter a name, such as the sending system and where it runs.',
    key: integ ? '' : checkKey(k) || (props.taken.includes(k) ? `Another integration already uses the key "${k}". Pick another.` : ''),
  };
}

async function save() {
  set(check());
  if (focusFirst(formEl.value)) return;
  busy.value = true;
  try {
    const k = form.key.trim();
    const body = integ
      ? { adapter: integ.adapter, name: form.name.trim() }
      : { adapter: 'generic', name: form.name.trim(), config: (chosen.value?.config ?? { settings: {}, messages: [] }) as Record<string, unknown> };
    emit('saved', (await api.put('/integrations/{key}', { path: { key: k }, body })).data);
  } catch (err) {
    const out = apiErrors(err, { '/name': 'Name', '/key': 'Key' });
    set(out.fields, out.other);
    focusFirst(formEl.value);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <AppDialog class="ops-dialog wide" open :title="integ ? `Rename ${integ.name}` : 'Add inbound integration'" @close="emit('cancel')">
    <form ref="formEl" class="ops-form" novalidate @submit.prevent="save" @focusout="recheck(($event.target as HTMLInputElement).name, check())">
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
        <label>Name
          <input v-model="form.name" v-bind="fieldAttrs(errors, uid, 'name')" autocomplete="off" placeholder="e.g. CRM production">
          <span v-if="errors.name" :id="`${uid}-name-err`" class="field-error">{{ errors.name }}</span>
        </label>
        <label>Key (part of the inbound URL)
          <input
            v-model="form.key" v-bind="fieldAttrs(errors, uid, 'key', !integ)" :readonly="!!integ" spellcheck="false" autocomplete="off"
            placeholder="crm" @input="keyTouched = true"
          >
          <span v-if="errors.key" :id="`${uid}-key-err`" class="field-error">{{ errors.key }}</span>
          <span v-else-if="!integ" :id="`${uid}-key-hint`" class="field-hint">{{ KEY_RULE }} It can't be changed later.</span>
        </label>
      </div>
      <p v-if="!integ" class="muted small">You can change everything a template sets up afterwards, on the Mapping tab, and test messages before any arrive.</p>
      <p class="error-summary" role="alert">{{ state.summary }}</p>
      <menu class="actions">
        <button type="button" @click="emit('cancel')">Cancel</button>
        <button type="submit" class="primary" :disabled="busy">{{ integ ? 'Save name' : 'Add integration' }}</button>
      </menu>
    </form>
  </AppDialog>
</template>
