<script setup lang="ts">
// Workflows, forms and T&M codes: what the system does when work moves, and the lists it uses.
import AppShell from '@/shared/components/AppShell.vue';
import type { Me } from '@/shared/app';
import AdminMain from './AdminMain.vue';

const allow = (me: Me) => (me.scopes.includes('admin:config') ? null : 'This client lacks the admin:config scope needed to manage workflows.');
</script>

<template>
  <AppShell title="Workflows" current="admin" app-class="admin-app" :allow="allow" login-intro="Sign in with an API client that has the admin:config scope.">
    <AdminMain />
  </AppShell>
</template>
