<script setup lang="ts">
// One inbound integration: how to point a sender at it, and its message log with replay.
import { computed, ref, watch } from 'vue';
import { api, type Answer } from '@/shared/api';
import { confirmDialog } from '@/shared/dialogs';
import { copyText } from '@/shared/clipboard';
import { fmtDateTime, humanize } from '@/shared/format';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';
import type { Adapter, Integration } from './IntegrationsTab.vue';

type Message = Answer<'/integrations/{key}/messages', 'get'>['items'][number];
type Status = Message['status'];

const props = defineProps<{ integ: Integration; adapter: Adapter | null; stamp: number }>();
const emit = defineEmits<{ edit: []; rotate: []; toggle: []; remove: []; changed: [] }>();

const filter = ref<'' | Status>('');
const items = ref<Message[]>([]);
const cursor = ref<string | null>(null);
const open = ref(new Set<string>());
const loadingMore = ref(false);

async function load(more = false) {
  const key = props.integ.key;
  const query = { limit: 100, ...(filter.value ? { status: filter.value } : {}), ...(more && cursor.value ? { before: cursor.value } : {}) };
  try {
    const page = (await api.get('/integrations/{key}/messages', { path: { key }, query })).data;
    if (props.integ.key !== key) return; // the user switched integrations while this loaded
    items.value = more ? [...items.value, ...page.items] : page.items;
    cursor.value = page.nextCursor ?? null;
  } catch (err) { toast(describeError(err), 'err'); }
}
watch(() => props.integ.key, () => { filter.value = ''; open.value = new Set(); });
watch(() => [props.integ.key, filter.value, props.stamp], () => { cursor.value = null; void load(); }, { immediate: true });

async function loadMore() {
  loadingMore.value = true;
  await load(true);
  loadingMore.value = false;
}

function toggleRow(id: string) {
  const next = new Set(open.value);
  if (!next.delete(id)) next.add(id);
  open.value = next;
}

const summarize = (m: Message): string => {
  if (m.status === 'failed') return (m.error as { message?: string } | null)?.message ?? 'failed';
  const r = (m.result ?? {}) as Record<string, unknown>;
  if (m.status === 'ignored') return (r.reason as string | undefined) ?? 'ignored';
  const parts = [humanize(r.action ?? 'processed')];
  if (r.number) parts.push(String(r.number));
  if (r.waitingOn) parts.push(`waiting on ${(r.waitingOn as string[]).join(', ')}`);
  if (r.conflicts) parts.push((r.conflicts as string[]).join(', '));
  const t = r.transition as { to?: string; notTaken?: string } | undefined;
  if (t) parts.push(t.to ? `→ ${humanize(t.to)}` : `not moved: ${t.notTaken}`);
  if ((r.done as string[] | undefined)?.length) parts.push((r.done as string[]).join(', '));
  return parts.join(' · ');
};

const inboundUrl = computed(() => location.origin + props.integ.inboundUrl);
const json = (v: unknown) => JSON.stringify(v, null, 2);

async function copyInbound() {
  if (await copyText(inboundUrl.value)) toast('Inbound URL copied.');
  else toast('Could not copy the URL.', 'err');
}

async function replay(m: Message) {
  try {
    const out = (await api.post('/integrations/{key}/messages/{id}/replay', { path: { key: props.integ.key, id: m.id } })).data;
    toast(out.status === 'failed' ? `Still failing: ${(out.error as { message?: string } | null)?.message}` : `Replayed: ${summarize(out)}`, out.status === 'failed' ? 'err' : '');
    emit('changed');
  } catch (err) { toast(describeError(err), 'err'); }
}

async function replayAllFailed() {
  const integ = props.integ;
  try {
    const { items: failed, nextCursor } = (await api.get('/integrations/{key}/messages', { path: { key: integ.key }, query: { status: 'failed', limit: 100 } })).data;
    if (!failed.length) { toast('No failed messages to replay.'); return; }
    const partial = nextCursor ? ' Only the first 100 failed messages are included; run again for the rest.' : '';
    if (!await confirmDialog({
      title: `Replay ${failed.length} failed message${failed.length === 1 ? '' : 's'} on "${integ.name}" one by one?`,
      message: partial.trim() || undefined, okLabel: 'Replay failed messages',
    })) return;
    let processed = 0;
    let stillFailing = 0;
    let requestErrors = 0;
    for (const m of failed) {
      try {
        const out = (await api.post('/integrations/{key}/messages/{id}/replay', { path: { key: integ.key, id: m.id } })).data;
        if (out.status === 'failed') stillFailing += 1; else processed += 1;
      } catch { requestErrors += 1; }
    }
    toast(`Replayed ${failed.length}: ${processed} processed, ${stillFailing} still failing${requestErrors ? `, ${requestErrors} request errors` : ''}.`, stillFailing + requestErrors ? 'err' : '');
    emit('changed');
  } catch (err) { toast(describeError(err), 'err'); }
}
</script>

<template>
  <div>
    <div class="block-head">
      <h2>{{ integ.name }}<span v-if="!integ.active" class="pill off">inactive</span></h2>
      <span class="controls small">
        <button type="button" class="small" @click="emit('edit')">Edit integration…</button>
        <button type="button" class="small danger" @click="emit('rotate')">Rotate secret…</button>
        <button type="button" class="small" :class="{ danger: integ.active }" @click="emit('toggle')">{{ integ.active ? 'Deactivate integration…' : 'Activate integration' }}</button>
        <button type="button" class="small danger" title="Only an integration that never received a message can be deleted" @click="emit('remove')">Delete integration…</button>
      </span>
    </div>
    <p class="muted small about">{{ adapter?.description ?? '' }}</p>
    <div class="small">Senders post signed messages to <code>{{ inboundUrl }}</code>
      <button class="small" type="button" @click="copyInbound">Copy inbound URL</button>. It understands:</div>
    <ul class="msg-types">
      <li v-for="t in adapter?.messages ?? []" :key="t.type"><code>{{ t.type }}</code> — {{ t.description }}</li>
    </ul>
    <div class="card-block">
      <div class="block-head">
        <h2>Messages</h2>
        <span class="controls small">
          <label class="inline">Show
            <select v-model="filter" aria-label="Show messages">
              <option value="">All messages</option><option value="failed">Failed</option><option value="processed">Processed</option><option value="ignored">Ignored</option>
            </select>
          </label>
          <button class="small" type="button" @click="replayAllFailed">Replay all failed…</button>
        </span>
      </div>
      <table v-if="items.length" class="grid">
        <thead><tr><th>Received</th><th>Type</th><th>Status</th><th>Outcome</th><th /></tr></thead>
        <tbody>
          <template v-for="m in items" :key="m.id">
            <tr class="clickable" @click="toggleRow(m.id)">
              <td>{{ fmtDateTime(m.receivedAt) }}</td>
              <td><code>{{ m.type ?? '—' }}</code></td>
              <td><span class="pill" :class="m.status">{{ m.status }}</span></td>
              <td class="outcome" :class="m.status">{{ summarize(m) }}</td>
              <td class="num"><button v-if="m.status === 'failed'" type="button" @click.stop="replay(m)">Replay message</button></td>
            </tr>
            <tr v-if="open.has(m.id)" class="msg-row">
              <td class="expand" colspan="5">
                <div class="small muted">Sender's message id {{ m.messageId }} · {{ m.attempts }} attempt{{ m.attempts === 1 ? '' : 's' }} · last run {{ fmtDateTime(m.processedAt) }}</div>
                <pre v-if="m.error" class="json">{{ json(m.error) }}</pre>
                <pre v-if="m.result" class="json">{{ json(m.result) }}</pre>
                <pre class="json">{{ json(m.payload) }}</pre>
              </td>
            </tr>
          </template>
        </tbody>
      </table>
      <p v-else class="empty">{{ filter ? `No ${filter} messages.` : 'No messages yet.' }}</p>
      <p v-if="cursor" class="load-more"><button type="button" :disabled="loadingMore" @click="loadMore">Load more messages</button></p>
    </div>
  </div>
</template>
