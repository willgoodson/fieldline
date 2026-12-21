<script setup lang="ts">
// Under the top bar: the alerts panel, the urgent banner and the list of changes the server refused.
import { fmtDateTime, humanize } from '@/shared/format';
import { confirmDialog } from '@/shared/dialogs';
import { toast } from '@/shared/toast';
import { alertsOpen, markRead, openJob, state } from './store';
import * as offline from './offline';
import type { Alert } from './types';

// The sync bar: shown only while there is no signal or something waits to be sent. Tapping it tries to send now.
let sending = false;
async function trySend() {
  if (sending) return;
  sending = true;
  try {
    const r = await offline.flush();
    if (r.applied) toast(`Sent ${r.applied} saved change${r.applied === 1 ? '' : 's'}`);
    else if (!offline.status().online) toast('Still no signal. Your changes stay saved on this phone.', 'warn');
  } finally { sending = false; }
}
const syncText = () => {
  const n = offline.syncState.pending;
  const things = `${n} change${n === 1 ? '' : 's'}`;
  if (!offline.syncState.online) return n ? `No signal · ${things} saved on this phone` : 'No signal · showing what this phone saved';
  return `${things} waiting to send`;
};

const urgent = () => state.alerts.items.filter((n) => n.urgent && !n.readAt);

async function openAlert(n: Alert) {
  alertsOpen.value = false;
  if (!n.readAt) await markRead({ ids: [n.id] });
  if (n.jobId) void openJob(n.jobId);
}

/** Plain words for why the server refused something done offline. */
function refusalText(e: offline.Refused['error'] = {}): string {
  if (e.code === 'not_assigned') return "this job isn't booked to your crew (it was moved, or never booked to you); ask dispatch";
  if (e.code === 'guard_failed' || e.details?.failures) return `the job was not ready: ${(e.details?.failures ?? []).map((f) => f.message).join('; ') || e.title}`;
  if (e.code === 'invalid_status_change') return `the booking had already moved on (${e.title})`;
  if (e.status === 412) return 'someone changed it while you were offline; open the job to see the latest and try again';
  return e.title ?? 'refused by the server';
}

async function dismissAll() {
  const refused = offline.syncState.refused;
  if (!refused.some((r) => r.type === 'upload') || await confirmDialog({ title: 'Dismiss all?', message: 'Photos that were never uploaded are deleted from the phone.', okLabel: 'Dismiss all', danger: true })) offline.dismissRejected();
}
async function dismissOne(r: offline.Refused) {
  if (r.type !== 'upload' || await confirmDialog({ title: 'Delete this photo from the phone?', message: 'It was never uploaded.', okLabel: 'Delete photo', danger: true })) offline.dismissRejected(r.id);
}
</script>

<template>
  <div class="sync-wrap" aria-live="polite">
  <button
    v-if="!offline.syncState.online || offline.syncState.pending" id="sync-pill" type="button" class="sync-bar" :class="{ off: !offline.syncState.online }"
    :title="offline.syncState.pending ? 'Saved on this phone. Sent automatically when there is signal.' : 'Showing what this phone saved last.'" @click="trySend"
  >
    <span class="sync-dot" aria-hidden="true" />
    <span class="sync-text">{{ syncText() }}</span>
    <span v-if="offline.syncState.pending" class="sync-act">{{ offline.syncState.online ? 'Send now' : 'Try now' }}</span>
  </button>
  </div>
  <section v-show="alertsOpen" id="alerts-panel" class="alerts-panel" aria-label="Alerts">
    <header><strong>Alerts</strong> <button id="alerts-read-all" type="button" class="small" :disabled="state.alerts.unread === 0" @click="markRead({ all: true })">Mark all alerts read</button></header>
    <ul id="alerts-list" class="alerts-list">
      <li v-for="n in state.alerts.items" :key="n.id">
        <button type="button" class="alert" :class="{ unread: !n.readAt, urgent: n.urgent }" @click="openAlert(n)">
          <span class="top"><span>{{ n.jobNumber ?? 'General' }}</span><span class="muted">{{ fmtDateTime(n.createdAt) }}</span></span>
          <span>{{ n.urgent ? `Urgent: ${n.message}` : n.message }}</span>
        </button>
      </li>
      <li v-if="!state.alerts.items.length" class="muted pad">No alerts.</li>
    </ul>
  </section>

  <div id="urgent-banner" class="urgent-banner" role="alert" :hidden="urgent().length === 0">
    <div v-for="n in urgent()" :key="n.id" class="urgent-item">
      <span><strong>URGENT </strong>{{ n.jobNumber ? `${n.jobNumber}: ` : '' }}{{ n.message }}</span>
      <button type="button" class="big" @click="openAlert(n)">{{ n.jobId ? 'Open job' : 'Dismiss alert' }}</button>
    </div>
  </div>

  <div id="sync-rejected" class="sync-rejected" role="alert" :hidden="!offline.syncState.refused.length">
    <template v-if="offline.syncState.refused.length">
      <div class="rej-head">
        <strong>{{ offline.syncState.refused.length }} change{{ offline.syncState.refused.length === 1 ? ' was' : 's were' }} not accepted</strong>
        <button type="button" class="small" @click="dismissAll">Dismiss all…</button>
      </div>
      <ul>
        <li v-for="r in offline.syncState.refused" :key="r.id">
          <button type="button" class="link" @click="r.jobId && openJob(r.jobId)">{{ r.jobNumber ? `${r.jobNumber}: ` : '' }}{{ r.label ?? humanize(r.type) }}</button>
          <span class="muted small"> — {{ refusalText(r.error) }}</span>
          <button v-if="r.type === 'upload'" type="button" class="small" title="The photo is still on this phone" @click="offline.retryUpload(r.id)">Retry upload</button>
          <button
            type="button" class="small" :aria-label="r.type === 'upload' ? 'Discard photo' : 'Dismiss'"
            :title="r.type === 'upload' ? 'Delete it from this phone' : 'Dismiss'" @click="dismissOne(r)"
          >✕</button>
        </li>
      </ul>
    </template>
  </div>
</template>
