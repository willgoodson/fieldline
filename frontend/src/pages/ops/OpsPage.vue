<script setup lang="ts">
// Operations: SLA risk and performance, inbound integrations (set up, traffic, replay), outbound webhooks
// (set up, test, health) and action targets for workflow send/notify steps.
import { ref } from 'vue';
import AppShell from '@/shared/components/AppShell.vue';
import type { Me } from '@/shared/app';
import OpsMain from './OpsMain.vue';
import { TAB_SCOPE } from './scopes';

const allow = (me: Me) => (Object.values(TAB_SCOPE).some((s) => me.scopes.includes(s)) && me.role !== 'contractor'
  ? null : 'This page needs reports:read, integrations:manage, webhooks:manage or admin:config.');

/** The Refresh button re-reads whatever tab is open. */
const refresh = ref(0);
</script>

<template>
  <AppShell
    title="Operations" current="ops" :allow="allow"
    login-intro="Sign in with an API client that has reports:read, integrations:manage, webhooks:manage or admin:config."
  >
    <template #actions><button id="refresh" type="button" title="Refresh" @click="refresh++">Refresh</button></template>
    <OpsMain :refresh="refresh" />
  </AppShell>
</template>
