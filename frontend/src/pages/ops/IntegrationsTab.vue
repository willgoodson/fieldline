<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { api, type Answer } from '@/shared/api';
import { confirmDialog } from '@/shared/dialogs';
import { fmtDateTime } from '@/shared/format';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';
import IntegrationDetail from './IntegrationDetail.vue';
import IntegrationDialog from './IntegrationDialog.vue';
import type { OpSpec, Preset } from './integrations/mapping';
import './integrations/integrations.css';
import SecretDialog, { type SecretItem } from './SecretDialog.vue';

export type Integration = Answer<'/integrations', 'get'>['items'][number];

const props = defineProps<{ active: boolean; refresh: number }>();

const integrations = ref<Integration[]>([]);
const presets = ref<Preset[]>([]);
const ops = ref<OpSpec[]>([]);
const fieldTypes = ref<string[]>([]);
/** The open integration has unsaved mapping changes. */
const dirty = ref(false);
const selected = ref<string | null>(null);
const loaded = ref(false);
/** Bumped after every reload, so the open integration re-reads its messages too. */
const stamp = ref(0);
const dialog = ref<{ integ: Integration | null } | null>(null);
const secret = ref<{ title: string; intro?: string; items: SecretItem[] } | null>(null);

const presetName = (i: Integration) => presets.value.find((p) => p.key === (i.config as { preset?: string }).preset)?.name ?? 'Custom mapping';
/** The list's one-line status: the last message, or for a polling integration its last check. */
function listStatus(i: Integration): string {
  if (i.mode === 'poll') {
    const s = i.pollStatus;
    if (!s?.lastAt) return 'checks a URL · not checked yet';
    return `checks a URL · ${s.status === 'failed' ? 'last check failed' : 'last checked'} ${fmtDateTime(s.lastAt)}`;
  }
  return i.lastMessageAt ? `last message ${fmtDateTime(i.lastMessageAt)}` : 'no messages yet';
}
const current = computed(() => integrations.value.find((i) => i.key === selected.value) ?? null);

async function load() {
  try {
    const [list, pr, op] = await Promise.all([
      api.get('/integrations'),
      presets.value.length ? null : api.get('/integrations/presets'),
      ops.value.length ? null : api.get('/integrations/operations'),
    ]);
    if (pr) presets.value = pr.data.items;
    if (op) { ops.value = op.data.items; fieldTypes.value = op.data.fieldTypes; }
    integrations.value = list.data.items;
    if (!integrations.value.some((i) => i.key === selected.value)) selected.value = integrations.value[0]?.key ?? null;
    loaded.value = true;
    stamp.value += 1;
  } catch (err) {
    toast(describeError(err), 'err');
  }
}
watch(() => [props.active, props.refresh], () => { if (props.active) void load(); }, { immediate: true });

function add() {
  dialog.value = { integ: null };
}

async function pick(key: string) {
  if (key === selected.value) return;
  if (dirty.value && !await confirmDialog({
    title: 'Leave without saving the mapping?', message: 'Your changes to this mapping will be lost.', okLabel: 'Discard changes', danger: true,
  })) return;
  dirty.value = false;
  selected.value = key;
}

function saved(out: { integration: { key: string; name: string; inboundUrl: string; mode: string }; inboundSecret?: string | null; created?: boolean } | null) {
  dialog.value = null;
  if (out?.integration.mode === 'poll') {
    toast(out.created ? `${out.integration.name} is set up. The first check runs within a minute.` : 'Changes saved.');
  } else if (out?.inboundSecret) {
    secret.value = {
      title: `${out.integration.name} is set up`,
      intro: 'Give the sending system the inbound URL and this secret. It signs every message with it (Standard Webhooks).',
      items: [
        { label: 'Inbound URL', value: location.origin + out.integration.inboundUrl, copyLabel: 'Copy inbound URL' },
        { label: 'Signing secret', value: out.inboundSecret, copyLabel: 'Copy secret' },
      ],
    };
  }
  if (out) { selected.value = out.integration.key; dirty.value = false; }
  void load();
}

async function rotate(integ: Integration) {
  if (!await confirmDialog({
    title: `Issue a new signing secret for "${integ.name}"?`,
    message: 'The current secret stops working at once, so messages from the sender fail until it uses the new one.',
    okLabel: 'Rotate secret', danger: true,
  })) return;
  try {
    const { inboundSecret } = (await api.post('/integrations/{key}/rotate-secret', { path: { key: integ.key } })).data;
    secret.value = {
      title: `New secret for ${integ.name}`,
      items: [
        { label: 'Inbound URL', value: location.origin + integ.inboundUrl, copyLabel: 'Copy inbound URL' },
        { label: 'Signing secret', value: inboundSecret, copyLabel: 'Copy secret' },
      ],
    };
    await load();
  } catch (err) { toast(describeError(err), 'err'); }
}

async function remove(integ: Integration) {
  if (!await confirmDialog({
    title: `Delete "${integ.name}"?`,
    message: 'Only an integration that never received a message can be deleted; one with a message log has to be deactivated instead. The sender\'s URL and secret stop working. This can\'t be undone.',
    okLabel: 'Delete integration', danger: true,
  })) return;
  try {
    await api.delete('/integrations/{key}', { path: { key: integ.key } });
    toast(`${integ.name} deleted`);
    await load();
  } catch (err) { toast(describeError(err), 'err'); }
}

async function setActive(integ: Integration, active: boolean) {
  if (!active && !await confirmDialog({
    title: `Deactivate "${integ.name}"?`,
    message: integ.mode === 'poll' ? 'Fieldline stops checking its URL until it is activated again.' : 'Its messages will be refused (401) until it is activated again.',
    okLabel: 'Deactivate integration', danger: true,
  })) return;
  try {
    await api.put('/integrations/{key}', { path: { key: integ.key }, body: { adapter: integ.adapter, name: integ.name, active } });
    toast(`${integ.name} ${integ.active ? 'deactivated' : 'activated'}`);
    await load();
  } catch (err) { toast(describeError(err), 'err'); }
}
</script>

<template>
  <section data-panel="integrations">
    <div class="split">
      <div>
        <button id="add-integration" type="button" class="primary block" @click="add">Add integration…</button>
        <ul id="integrations" class="plain">
          <li v-if="loaded && !integrations.length" class="empty">No integrations yet. Add one to let another system, such as a CRM, an 811 center or a GIS, send work in.</li>
          <li v-for="i in integrations" :key="i.key">
            <button type="button" :aria-current="i.key === selected" @click="pick(i.key)">
              <span class="name">{{ i.name }}</span>
              <span class="meta">{{ i.key }} · {{ presetName(i) }}</span>
              <span class="meta">{{ listStatus(i) }}</span>
              <span class="counts">
                <span v-if="!i.active" class="pill off">inactive</span>
                <span v-for="s in (['processed', 'ignored', 'failed'] as const)" :key="s" class="pill" :class="{ [s]: i.last24h?.[s] }" title="last 24 hours">{{ i.last24h?.[s] ?? 0 }} {{ s }}</span>
              </span>
            </button>
          </li>
        </ul>
      </div>
      <div v-if="current" id="integration-detail" class="detail">
        <IntegrationDetail
          :integ="current" :ops="ops" :field-types="fieldTypes" :presets="presets" :stamp="stamp"
          @edit="dialog = { integ: current }" @rotate="rotate(current)" @toggle="setActive(current, !current.active)" @remove="remove(current)" @changed="load"
          @dirty="dirty = $event"
        />
      </div>
    </div>
    <IntegrationDialog v-if="dialog" :integ="dialog.integ" :presets="presets" :taken="integrations.map((i) => i.key)" @cancel="dialog = null" @saved="saved" />
    <SecretDialog v-if="secret" :title="secret.title" :intro="secret.intro" :items="secret.items" @done="secret = null" />
  </section>
</template>
