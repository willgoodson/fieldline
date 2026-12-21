<script setup lang="ts">
// Setup: the people, crews, departments and companies the rest of the system runs on.
import AppShell from '@/shared/components/AppShell.vue';
import SetupMain from './SetupMain.vue';

import { allowPage } from '@/shared/nav';

const allow = allowPage('people');
</script>

<template>
  <AppShell title="People" current="people" :allow="allow" login-intro="For admins: people, crews and departments.">
    <SetupMain />
  </AppShell>
</template>
