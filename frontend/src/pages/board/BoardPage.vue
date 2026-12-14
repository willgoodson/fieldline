<script setup lang="ts">
// Dispatch board page: the shell (sign-in, top bar with Refresh) around BoardView, which holds the board itself.
import { ref } from 'vue';
import type { Me } from '@/shared/app';
import AppShell from '@/shared/components/AppShell.vue';
import BoardView from './BoardView.vue';

const ROLES = ['admin', 'dispatcher', 'department_lead', 'read_only'];
const allow = (me: Me) => (ROLES.includes(me.role)
  ? null
  : 'The dispatch board is for dispatchers and department leads. Field techs and contractors: use the Field app.');
const view = ref<InstanceType<typeof BoardView> | null>(null);
</script>

<template>
  <AppShell
    title="Dispatch" current="board" app-class="board-app" :allow="allow"
    login-intro="Sign in with an API client that has the dispatcher (or admin) role."
  >
    <template #actions><button id="refresh" type="button" title="Refresh" @click="view?.refresh()">Refresh</button></template>
    <BoardView ref="view" />
  </AppShell>
</template>
