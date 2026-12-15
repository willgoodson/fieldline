<script setup lang="ts">
// The messages an integration received, newest first, with replay for failed ones and "Test this message".
import { ref, watch } from 'vue';
import { api, type Answer } from '@/shared/api';
import { confirmDialog } from '@/shared/dialogs';
import { fmtDateTime, humanize } from '@/shared/format';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';
import type { Integration } from '../IntegrationsTab.vue';

type Message = Answer<'/integrations/{key}/messages', 'get'>['items'][number];
type Status = Message['status'];

const props = defineProps<{ integ: Integration; stamp: number }>();
const emit = defineEmits<{ changed: []; test: [payload: unknown] }>();

const filter = ref<'' | Status>('');
const items = ref<Message[]>([]);
const cursor = ref<string | null>(null);
const open = ref(new Set<string>());
const loaded = ref(false);
const loadingMore = ref(false);

async function load(more = false) {
  const key = props.integ.key;
  const query = { limit: 100, ...(filter.value ? { status: filter.value } : {}), ...(more && cursor.value ? { before: cursor.value } : {}) };
  try {
    const page = (await api.get('/integrations/{key}/messages', { path: { key }, query })).data;
    if (props.integ.key !== key) return; // the user switched integrations while this loaded
    items.value = more ? [...items.value, ...page.items] : page.items;
    cursor.value = page.nextCursor ?? null;
    loaded.value = true;
  } catch (err) { toast(describeError(err), 'err'); }
}
watch(() => props.integ.key, () => { filter.value = ''; open.value = new Set(); loaded.value = false; });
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

type Failure = { message?: string; code?: string; details?: { step?: number } } | null;
/** A stored error in words: the step it happened in, then the message without Markdown backticks. */
const errorText = (e: unknown): string => {
  const f = e as Failure;
  const msg = (f?.message ?? 'Failed').replace(/`/g, '');
  const step = f?.details?.step;
  return step && !/^Message '.*', step \d/.test(msg) ? `Step ${step}: ${msg}` : msg;
};
/** Replaying runs the same mapping on the same data: it only helps once the mapping or the job has changed. */
const replayHint = (m: Message): string => (new Date(props.integ.updatedAt) > new Date(m.processedAt)
  ? 'The mapping changed since this ran, so replaying may now work.'
  : 'Replaying will fail again until the mapping or the job changes.');
const rowName = (m: Message) => `${m.type ?? 'message'}${m.jobNumber || m.reference ? ` for ${m.jobNumber ?? m.reference}` : ''} received ${fmtDateTime(m.receivedAt)}`;

const summarize = (m: Message): string => {
  if (m.status === 'failed') return errorText(m.error);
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
const json = (v: unknown) => JSON.stringify(v, null, 2);

async function replay(m: Message) {
  try {
    const out = (await api.post('/integrations/{key}/messages/{id}/replay', { path: { key: props.integ.key, id: m.id } })).data;
    toast(out.status === 'failed' ? `Still failing. ${errorText(out.error)}` : `Replayed: ${summarize(out)}`, out.status === 'failed' ? 'err' : '');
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
  <div class="message-log">
    <div class="block-head">
      <label class="inline">Show
        <select v-model="filter">
          <option value="">All messages</option><option value="failed">Failed</option><option value="processed">Processed</option><option value="ignored">Ignored</option>
        </select>
      </label>
      <button v-if="integ.last24h?.failed || filter === 'failed'" class="small" type="button" @click="replayAllFailed">Replay all failed…</button>
    </div>
    <div v-if="items.length" class="table-wrap">
      <table class="grid stack-table msg-table">
        <thead><tr><th>Received</th><th>Type</th><th>About</th><th>Status</th><th>Outcome</th><th><span class="visually-hidden">Actions</span></th></tr></thead>
        <tbody>
          <template v-for="m in items" :key="m.id">
            <tr class="msg-main" :class="{ open: open.has(m.id) }">
              <td class="when">{{ fmtDateTime(m.receivedAt) }}</td>
              <td data-label="Type"><code>{{ m.type ?? '—' }}</code></td>
              <td data-label="About" :class="{ blank: !m.jobNumber && !m.reference }">
                <span>
                  <a v-if="m.jobId && m.jobNumber" :href="`/workorders/#job=${encodeURIComponent(m.jobId)}`">{{ m.jobNumber }}</a>
                  <template v-if="m.reference && m.reference !== m.jobNumber">{{ m.jobNumber ? ' · ' : '' }}{{ m.reference }}</template>
                  <template v-if="!m.jobNumber && !m.reference">—</template>
                </span>
              </td>
              <td class="status"><span class="pill" :class="m.status">{{ m.status }}</span></td>
              <td data-label="Outcome" class="outcome" :class="m.status">
                <div>
                  {{ summarize(m) }}
                  <span v-if="m.status === 'failed'" :id="`hint-${m.id}`" class="muted small block">{{ replayHint(m) }}</span>
                </div>
              </td>
              <td class="row-actions">
                <button
                  type="button" class="small" :aria-expanded="open.has(m.id)" :aria-controls="`detail-${m.id}`"
                  :aria-label="`${open.has(m.id) ? 'Hide' : 'View'} ${rowName(m)}`" @click="toggleRow(m.id)"
                >{{ open.has(m.id) ? 'Hide' : 'View' }}</button>
                <button
                  v-if="m.status === 'failed'" type="button" class="small" :aria-label="`Replay ${rowName(m)}`" :aria-describedby="`hint-${m.id}`"
                  @click="replay(m)"
                >Replay</button>
              </td>
            </tr>
            <tr v-if="open.has(m.id)" :id="`detail-${m.id}`" class="msg-row">
              <td class="expand" colspan="6"><div class="expand-body">
                <p v-if="m.status === 'failed'" class="msg-error" role="note"><strong>Why it failed:</strong> {{ errorText(m.error) }}</p>
                <p class="small muted">
                  Sender's message id <code>{{ m.messageId }}</code> · {{ m.attempts }} attempt{{ m.attempts === 1 ? '' : 's' }} · last run {{ fmtDateTime(m.processedAt) }}
                </p>
                <div class="btn-row">
                  <button type="button" class="small" :aria-label="`Test ${rowName(m)} against the mapping`" @click="emit('test', m.payload)">Test this message…</button>
                </div>
                <details class="small">
                  <summary>Details (raw JSON)</summary>
                  <template v-if="m.error"><h4 class="raw-head">Error</h4><pre class="json">{{ json(m.error) }}</pre></template>
                  <template v-if="m.result"><h4 class="raw-head">Result</h4><pre class="json">{{ json(m.result) }}</pre></template>
                  <h4 class="raw-head">Message as received</h4><pre class="json">{{ json(m.payload) }}</pre>
                </details>
              </div></td>
            </tr>
          </template>
        </tbody>
      </table>
    </div>
    <p v-else-if="loaded" class="empty">{{ filter ? `No ${filter} messages.` : 'No messages yet. Give the sender the inbound URL and secret, or test a message first.' }}</p>
    <p v-if="cursor" class="load-more"><button type="button" :disabled="loadingMore" @click="loadMore">Load more messages</button></p>
  </div>
</template>
