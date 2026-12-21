<script setup lang="ts">
// One inbound integration: where the sender posts (or which URL Fieldline checks, with the last and next check), its
// message log, its mapping and a test bench for messages.
import { computed, nextTick, provide, ref, watch } from 'vue';
import { api } from '@/shared/api';
import { copyText } from '@/shared/clipboard';
import MoreMenu from '@/shared/components/MoreMenu.vue';
import ProblemAlert from '@/shared/components/ProblemAlert.vue';
import TabBar from '@/shared/components/TabBar.vue';
import { confirmDialog } from '@/shared/dialogs';
import { fmtDateTime, relTime } from '@/shared/format';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';
import DryRunPanel from './integrations/DryRunPanel.vue';
import PollPreview from './integrations/PollPreview.vue';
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
const mappingEl = ref<HTMLElement | null>(null);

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
const inboundUrl = computed(() => location.origin + props.integ.inboundUrl);
const polling = computed(() => props.integ.mode === 'poll' && !!props.integ.poll);

// Pull mode: the last and next check, and "Check now".
type Counts = NonNullable<NonNullable<Integration['pollStatus']>['counts']>;
const status = computed(() => props.integ.pollStatus ?? null);
const checking = ref(false);
const every = (m: number) => (m === 1 ? 'every minute' : m % 60 === 0 ? `every ${m / 60 === 1 ? 'hour' : `${m / 60} hours`}` : `every ${m} minutes`);
function countsText(c: Counts): string {
  const done = ([['processed', c.processed], ['ignored', c.ignored], ['failed', c.failed]] as const).filter(([, n]) => n).map(([k, n]) => `${n} ${k}`);
  let text = `${c.fetched} item${c.fetched === 1 ? '' : 's'}, ${c.new} new`;
  if (done.length) text += ` (${done.join(', ')})`;
  return text;
}
function nextText(): string {
  const s = status.value;
  if (!props.integ.active) return 'Paused while the integration is inactive';
  if (s?.running || checking.value) return 'Checking now…';
  if (!s?.nextAt) return '—';
  const mins = Math.round((Date.parse(s.nextAt) - Date.now()) / 60_000);
  const when = mins <= 0 ? 'within a minute' : mins < 60 ? `in ${mins} min` : fmtDateTime(s.nextAt);
  return s.failures > 1 ? `${when}, waiting longer after ${s.failures} failed checks` : when;
}
async function checkNow() {
  checking.value = true;
  try {
    const out = (await api.post('/integrations/{key}/poll-now', { path: { key: props.integ.key } })).data;
    if (out.status === 'ok') toast(`Checked: ${countsText(out.counts)}.`);
    else toast('The check failed. See the reason above.', 'err');
    emit('changed');
  } catch (err) {
    toast(describeError(err), 'err');
  } finally {
    checking.value = false;
  }
}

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
  if (saveError.value) void focusProblem();
}

/** After a refused save: the cursor goes to the first field with a problem (its message type and "More options"
 * opened), or to the summary when no field shows one. */
async function focusProblem() {
  await nextTick();
  const root = mappingEl.value;
  if (!root) return;
  const target = root.querySelector<HTMLElement>('[aria-invalid="true"]')
    ?? root.querySelector<HTMLElement>('.mapping .error')?.closest<HTMLElement>('label, .expr-row, .step, .msg-section, .card-block') ?? null;
  for (let d = target?.closest('details'); d; d = d.parentElement?.closest('details')) d.open = true;
  const focusable = target && (target.matches('input, select, textarea') ? target : target.querySelector<HTMLElement>('input, select, textarea'));
  if (focusable) { focusable.focus(); focusable.scrollIntoView({ block: 'center' }); return; }
  const summary = root.querySelector<HTMLElement>('.problem-summary, .problem-alert, [role="alert"]');
  summary?.setAttribute('tabindex', '-1');
  summary?.focus();
}
/** Problem lines in the summary, as plain text. */
const plainProblem = (m: string) => m.replace(/`/g, '');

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
        <button type="button" class="small" @click="emit('edit')">Edit…</button>
        <MoreMenu :label="`More for ${integ.name}`">
          <button v-if="!polling" type="button" role="menuitem" @click="emit('rotate')">Rotate secret…</button>
          <button type="button" role="menuitem" @click="emit('toggle')">{{ integ.active ? 'Deactivate integration…' : 'Activate integration' }}</button>
          <button type="button" role="menuitem" class="danger" @click="emit('remove')">Delete integration…</button>
        </MoreMenu>
      </span>
    </div>
    <p v-if="polling && integ.poll" class="small about">
      Fieldline checks <code class="about-url">{{ integ.poll.url }}</code> {{ every(integ.poll.intervalMinutes) }}
      <span v-if="preset" class="muted"> · started from the {{ preset.name }} template</span>
    </p>
    <p v-else class="small about">
      Senders post signed messages to <code>{{ inboundUrl }}</code>
      <button class="small" type="button" @click="copyInbound">Copy inbound URL</button>
      <span v-if="preset" class="muted"> · started from the {{ preset.name }} template</span>
    </p>

    <section v-if="polling" class="poll-status" :class="status?.status ?? ''" aria-label="URL checks">
      <div class="poll-status-head">
        <dl class="poll-facts">
          <div>
            <dt>Last check</dt>
            <dd v-if="status?.lastAt"><time :datetime="status.lastAt" :title="fmtDateTime(status.lastAt)">{{ relTime(status.lastAt) }}</time>{{ status.status === 'failed' ? ', failed' : status.counts ? `: ${countsText(status.counts)}` : '' }}</dd>
            <dd v-else>Not checked yet</dd>
          </div>
          <div><dt>Next check</dt><dd>{{ nextText() }}</dd></div>
        </dl>
        <button type="button" class="small" :disabled="checking || !integ.active" @click="checkNow">{{ checking ? 'Checking…' : 'Check now' }}</button>
      </div>
      <p v-if="status?.error" class="poll-error small" role="status">{{ status.status === 'failed' && !status.counts?.fetched ? 'Why it failed: ' : '' }}{{ status.error }}</p>
    </section>

    <TabBar v-model="tab" :tabs="tabs" label="Integration sections" />

    <MessageLog v-show="tab === 'messages'" :integ="integ" :stamp="stamp" @changed="emit('changed')" @test="testMessage" />

    <div v-show="tab === 'mapping'" ref="mappingEl">
      <div v-if="problems.length" class="problem-summary" role="alert">
        <strong>The mapping was not saved: {{ problems.length }} problem{{ problems.length === 1 ? '' : 's' }} to fix.</strong>
        <ul><li v-for="p in problems" :key="p.path + p.message">{{ plainProblem(p.message) }}</li></ul>
      </div>
      <ProblemAlert v-else :error="saveError" />
      <MappingEditor v-model="draft" :ops="ops" :field-types="fieldTypes" />
      <div class="save-bar">
        <span class="muted small">{{ dirty ? 'You have unsaved changes. Test a message before you save, if you like.' : 'No unsaved changes.' }}</span>
        <button v-if="dirty" type="button" @click="discard">Discard changes</button>
        <button type="button" class="primary" :disabled="busy || !dirty" @click="save">{{ busy ? 'Saving…' : 'Save mapping' }}</button>
      </div>
    </div>

    <PollPreview v-if="polling" v-show="tab === 'test'" :integ-key="integ.key" :draft="dirty ? draft : null" @use="testMessage" />
    <DryRunPanel
      v-show="tab === 'test'" :integ-key="integ.key" :draft="dirty ? draft : null" :sample="sample" :messages="draft.messages"
      @problems="problems = $event"
    />
  </div>
</template>
