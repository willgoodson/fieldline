<script setup lang="ts">
// Setup: the people, crews, departments and companies the rest of the system runs on.
import AppShell from '@/shared/components/AppShell.vue';
import type { Me } from '@/shared/app';
import SetupMain from './SetupMain.vue';

const allow = (me: Me) => (me.scopes.includes('admin:config') ? null : 'Setup needs an admin sign-in (admin:config).');
</script>

<template>
  <AppShell title="People" current="people" :allow="allow" login-intro="Sign in as an admin (admin:config; admin:clients to manage people).">
    <SetupMain />
  </AppShell>
</template>
