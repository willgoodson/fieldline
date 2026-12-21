<script setup lang="ts">
// Dispatch board page: the shell (sign-in, top bar with Refresh) around BoardView, which holds the board itself.
import { ref } from 'vue';
import AppShell from '@/shared/components/AppShell.vue';
import BoardView from './BoardView.vue';

import { allowPage } from '@/shared/nav';

const allow = allowPage('board');
const view = ref<InstanceType<typeof BoardView> | null>(null);
</script>

<template>
  <AppShell
    title="Dispatch" current="board" app-class="board-app" :allow="allow"
    login-intro="For dispatchers, department leads and admins."
  >
    <template #actions><button id="refresh" type="button" title="Refresh" @click="view?.refresh()">Refresh</button></template>
    <BoardView ref="view" />
  </AppShell>
</template>
