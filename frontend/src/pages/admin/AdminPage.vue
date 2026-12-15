<script setup lang="ts">
// Workflows, forms and T&M codes: what the system does when work moves, and the lists it uses.
import AppShell from '@/shared/components/AppShell.vue';
import AdminMain from './AdminMain.vue';

import { allowPage } from '@/shared/nav';

const allow = allowPage('admin');
</script>

<template>
  <AppShell title="Workflows" current="admin" app-class="admin-app" :allow="allow" login-intro="For admins: workflows, forms and T&M codes.">
    <AdminMain />
  </AppShell>
</template>
