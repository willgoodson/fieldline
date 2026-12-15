<script setup lang="ts">
// One inbound integration: where the sender posts, its message log, its mapping and a test bench for messages.
import { computed, provide, ref, watch } from 'vue';
import { api } from '@/shared/api';
import { copyText } from '@/shared/clipboard';
import MoreMenu from '@/shared/components/MoreMenu.vue';
import ProblemAlert from '@/shared/components/ProblemAlert.vue';
import TabBar from '@/shared/components/TabBar.vue';
import { confirmDialog } from '@/shared/dialogs';
import { toast } from '@/shared/toast';
import DryRunPanel from './integrations/DryRunPanel.vue';
import MappingEditor from './integrations/MappingEditor.vue';
import MessageLog from './integrations/MessageLog.vue';
import { PROBLEMS, toMapping, type ConfigProblem, type MappingConfig, type OpSpec, type Preset } from './integrations/mapping';
import type { Integration } from './IntegrationsTab.vue';

const props = defineProps<{ integ: Integration; ops: OpSpec[]; fieldTypes: string[]; presets: Preset[]; stamp: number }>();
const emit = defineEmits<{ edit: []; rotate: []; toggle: []; remove: []; changed: []; dirty: [dirty: boolean] }>();

const tab = ref('messages');
const draft = ref<MappingConfig>(toMapping(props.integ.config));
const saved = ref(JSON.stringify(draft.value));
const dirty = computed(() => JSON.stringify(draft.value) !== saved.value);
watch(dirty, (d) => emit('dirty', d));
const problems = ref<ConfigProblem[]>([]);
provide(PROBLEMS, problems);
const saveError = ref<unknown>(null);
const busy = ref(false);
const sample = ref('');

function reset() {
  draft.value = toMapping(props.integ.config);
  saved.value = JSON.stringify(draft.value);
  problems.value = [];
  saveError.value = null;
}
watch(() => props.integ.key, () => {
  reset();
  sample.value = '';
  tab.value = props.integ.lastMessageAt ? 'messages' : 'mapping';
}, { immediate: true });
// A reload brings the stored config; take it unless the admin is editing.
watch(() => props.integ.config, () => { if (!dirty.value) reset(); });

const preset = computed(() => props.presets.find((p) => p.key === draft.value.preset) ?? null);
const tabs = computed(() => [
  { key: 'messages', label: 'Messages', count: props.integ.last24h?.failed ? `${props.integ.last24h.failed} failed` : undefined },
  { key: 'mapping', label: dirty.value ? 'Mapping (unsaved)' : 'Mapping' },
  { key: 'test', label: 'Test a message' },
]);
const types = computed(() => draft.value.messages.map((m) => m.type).filter(Boolean));
const inboundUrl = computed(() => location.origin + props.integ.inboundUrl);

async function copyInbound() {
  if (await copyText(inboundUrl.value)) toast('Inbound URL copied.');
  else toast('Could not copy the URL.', 'err');
}

async function save() {
  busy.value = true;
  saveError.value = null;
  try {
    const body = { adapter: 'generic', name: props.integ.name, config: draft.value as unknown as Record<string, unknown> };
    await api.put('/integrations/{key}', { path: { key: props.integ.key }, body });
    saved.value = JSON.stringify(draft.value);
    problems.value = [];
    toast('Mapping saved.');
    emit('changed');
  } catch (err) {
    saveError.value = err;
    problems.value = (err as { body?: { details?: { problems?: ConfigProblem[] } } }).body?.details?.problems ?? [];
  } finally {
    busy.value = false;
  }
}

async function discard() {
  if (!await confirmDialog({ title: 'Discard your changes to the mapping?', okLabel: 'Discard changes', danger: true })) return;
  reset();
}

function testMessage(payload: unknown) {
  sample.value = JSON.stringify(payload, null, 2);
  tab.value = 'test';
}
</script>

<template>
  <div>
    <div class="block-head">
      <h2>{{ integ.name }}<span v-if="!integ.active" class="pill off">inactive</span></h2>
      <span class="controls small">
        <button type="button" class="small" @click="emit('edit')">Rename…</button>
        <MoreMenu :label="`More for ${integ.name}`">
          <button type="button" role="menuitem" @click="emit('rotate')">Rotate secret…</button>
          <button type="button" role="menuitem" @click="emit('toggle')">{{ integ.active ? 'Deactivate integration…' : 'Activate integration' }}</button>
          <button type="button" role="menuitem" class="danger" @click="emit('remove')">Delete integration…</button>
        </MoreMenu>
      </span>
    </div>
    <p class="small about">
      Senders post signed messages to <code>{{ inboundUrl }}</code>
      <button class="small" type="button" @click="copyInbound">Copy inbound URL</button>
      <span v-if="preset" class="muted"> · started from the {{ preset.name }} template</span>
    </p>

    <TabBar v-model="tab" :tabs="tabs" label="Integration sections" />

    <MessageLog v-show="tab === 'messages'" :integ="integ" :stamp="stamp" @changed="emit('changed')" @test="testMessage" />

    <div v-show="tab === 'mapping'">
      <div v-if="problems.length" class="problem-summary" role="alert">
        <strong>The mapping was not saved: {{ problems.length }} problem{{ problems.length === 1 ? '' : 's' }} to fix.</strong>
        <ul><li v-for="p in problems" :key="p.path + p.message">{{ p.message }}</li></ul>
      </div>
      <ProblemAlert v-else :error="saveError" />
      <MappingEditor v-model="draft" :ops="ops" :field-types="fieldTypes" />
      <div class="save-bar">
        <span class="muted small">{{ dirty ? 'You have unsaved changes. Test a message before you save, if you like.' : 'No unsaved changes.' }}</span>
        <button v-if="dirty" type="button" @click="discard">Discard changes</button>
        <button type="button" class="primary" :disabled="busy || !dirty" @click="save">{{ busy ? 'Saving…' : 'Save mapping' }}</button>
      </div>
    </div>

    <DryRunPanel
      v-show="tab === 'test'" :integ-key="integ.key" :draft="dirty ? draft : null" :sample="sample" :types="types"
      @problems="problems = $event"
    />
  </div>
</template>
