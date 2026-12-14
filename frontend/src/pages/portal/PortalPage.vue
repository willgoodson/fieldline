<script setup lang="ts">
// Field app: one phone-friendly page for every field technician, in-house or contractor. Today's bookings first, alerts,
// directions, and the evidence a job still needs, over the public API. The API scopes everything to the caller, so this
// page never filters for security, only for display. It works with no signal (offline.ts) and installs on the phone
// (the manifest and service worker the build adds next to it).
import type { Me } from '@/shared/app';
import AppShell from '@/shared/components/AppShell.vue';
import PortalMain from './PortalMain.vue';
import * as offline from './offline';
import { alertsOpen, state } from './store';
import { toast } from '@/shared/toast';

// Technicians and contractors work here; so can internal staff (to see what a tech sees). Anyone who can read jobs may sign in.
const allow = (me: Me) => (me.scopes?.includes('jobs:read') ? null : 'This login cannot read jobs, so the field app has nothing to show.');
const offlineMe = () => offline.cachedValue<Me>('me');

async function trySend() {
  const r = await offline.flush();
  if (r.applied) toast(`Sent ${r.applied} saved change${r.applied === 1 ? '' : 's'}`);
  else if (!offline.status().online) toast('Still no signal. Your changes stay saved on this phone.', 'warn');
}
const pillText = () => (!offline.syncState.online
  ? (offline.syncState.pending ? `No signal · ${offline.syncState.pending} waiting` : 'No signal')
  : `${offline.syncState.pending} waiting to send`);
</script>

<template>
  <AppShell
    title="Field app" current="portal" :allow="allow" :offline-me="offlineMe"
    login-intro="Enter the sign-in code from your office, or your client ID and secret."
  >
    <template #actions>
      <span v-if="state.crewNote" id="crews" class="muted">{{ state.crewNote }}</span>
      <button
        v-if="!offline.syncState.online || offline.syncState.pending" id="sync-pill" type="button" class="sync-pill" :class="{ off: !offline.syncState.online }"
        :title="offline.syncState.pending ? 'Saved on this phone. Sent automatically when there is signal. Tap to try now.' : 'Showing what this phone saved last.'" @click="trySend"
      >{{ pillText() }}</button>
      <button
        id="bell" type="button" class="bell" :aria-label="state.alerts.unread ? `Alerts, ${state.alerts.unread} unread` : 'Alerts'"
        :aria-expanded="alertsOpen" aria-controls="alerts-panel" @click.stop="alertsOpen = !alertsOpen"
      >🔔 <span id="bell-count" class="badge-bad" :hidden="state.alerts.unread === 0">{{ state.alerts.unread > 99 ? '99+' : state.alerts.unread }}</span></button>
    </template>
    <PortalMain />
  </AppShell>
</template>
