<script setup lang="ts">
// Operations: SLA risk and performance, inbound integrations (set up, traffic, replay), outbound webhooks
// (set up, test, health) and action targets for workflow send/notify steps.
import { ref } from 'vue';
import AppShell from '@/shared/components/AppShell.vue';
import OpsMain from './OpsMain.vue';

import { allowPage } from '@/shared/nav';

const allow = allowPage('ops');

/** The Refresh button re-reads whatever tab is open. */
const refresh = ref(0);
</script>

<template>
  <AppShell
    title="Operations" current="ops" :allow="allow"
    login-intro="SLA reports, integrations and webhooks."
  >
    <template #actions><button id="refresh" type="button" title="Refresh" @click="refresh++">Refresh</button></template>
    <OpsMain :refresh="refresh" />
  </AppShell>
</template>
