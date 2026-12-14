<script setup lang="ts">
// Add or edit an inbound integration. Saving a new one answers with its signing secret (shown once by the parent).
import { computed, reactive, ref, watch } from 'vue';
import { api, type Answer } from '@/shared/api';
import AppDialog from '@/shared/components/AppDialog.vue';
import { describeError } from '@/shared/problem';
import { KEY_ERROR, KEY_PATTERN, parseConfig } from './config';
import type { Adapter, Integration } from './IntegrationsTab.vue';

type Saved = Answer<'/integrations/{key}', 'put'>;

const props = defineProps<{ integ: Integration | null; adapters: Adapter[]; taken: string[] }>();
const emit = defineEmits<{ cancel: []; saved: [out: Saved] }>();

/** First sentence of an adapter's description, for the one-line choice list. */
const firstSentence = (s: string) => (String(s ?? '').match(/^.*?[.!?](\s|$)/)?.[0] ?? String(s ?? '')).trim();

const integ = props.integ;
const fixed = integ ? props.adapters.find((a) => a.key === integ.adapter) ?? null : null;
const form = reactive({
  adapter: integ?.adapter ?? props.adapters[0]?.key ?? '',
  name: integ?.name ?? '',
  key: integ?.key ?? '',
  config: JSON.stringify(integ?.config ?? fixed?.configDefaults ?? {}, null, 2),
});
let configTouched = !!integ;
let keyTouched = !!integ;
const markKey = () => { keyTouched = true; };
const markConfig = () => { configTouched = true; };
const error = ref('');
const busy = ref(false);
const chosen = computed(() => props.adapters.find((a) => a.key === form.adapter) ?? null);

// The adapter's defaults fill the config and the key until the person types their own.
watch(chosen, (a) => {
  if (!a || integ) return;
  if (!configTouched) form.config = JSON.stringify(a.configDefaults ?? {}, null, 2);
  if (!keyTouched && !props.taken.includes(a.key)) form.key = a.key;
}, { immediate: true });

async function save() {
  error.value = '';
  busy.value = true;
  try {
    const k = form.key.trim();
    if (!KEY_PATTERN.test(k)) throw new Error(KEY_ERROR);
    if (!integ && props.taken.includes(k)) throw new Error(`Key: "${k}" is already used by another integration.`);
    const a = chosen.value;
    if (!a) throw new Error('Adapter: pick one.');
    const body = { adapter: a.key, name: form.name.trim(), config: parseConfig(form.config, 'Adapter config') };
    emit('saved', (await api.put('/integrations/{key}', { path: { key: k }, body })).data);
  } catch (err) {
    error.value = describeError(err);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <AppDialog class="ops-dialog wide" open :title="integ ? `Edit ${integ.name}` : 'Add inbound integration'" @close="emit('cancel')">
    <form class="ops-form" @submit.prevent="save">
      <p v-if="!integ" class="muted small">An external system posts signed messages to this integration. It acts through its own service client, so its changes are audited.</p>
      <div v-if="integ" class="adapter-fixed">
        <span class="muted small">Adapter</span>
        <div><strong>{{ fixed?.name ?? integ.adapter }}</strong> ({{ integ.adapter }}). It can't change; add a new integration to use another adapter.</div>
      </div>
      <fieldset v-else class="adapter-list">
        <legend>Adapter</legend>
        <label v-for="a in adapters" :key="a.key" class="adapter-option">
          <input v-model="form.adapter" type="radio" name="adapter" :value="a.key" required>
          <span><strong>{{ a.name }}</strong><span class="muted small"> {{ firstSentence(a.description) }}</span></span>
        </label>
      </fieldset>
      <div class="form-row">
        <label>Name <input v-model="form.name" name="name" required placeholder="e.g. BSS production"></label>
        <label>Key (part of the inbound URL)
          <input v-model="form.key" name="key" required pattern="^[a-z][a-z0-9_\-]*$" :readonly="!!integ" spellcheck="false" placeholder="bss" @input="markKey">
        </label>
      </div>
      <div class="small muted">Messages it understands:</div>
      <ul class="msg-types"><li v-for="m in chosen?.messages ?? []" :key="m.type"><code>{{ m.type }}</code> — {{ m.description }}</li></ul>
      <label>Adapter config (JSON)
        <textarea v-model="form.config" name="config" rows="8" spellcheck="false" @input="markConfig" />
        <span class="muted small">Starts from the adapter's defaults. Change the mapping here, for example which job type a BSS order type creates.</span>
      </label>
      <p class="error" role="alert">{{ error }}</p>
      <menu class="actions">
        <button type="button" @click="emit('cancel')">Cancel</button>
        <button type="submit" class="primary" :disabled="busy">{{ integ ? 'Save changes' : 'Add integration' }}</button>
      </menu>
    </form>
  </AppDialog>
</template>
