<script setup lang="ts">
// The top bar of every page: title, links between the pages, who is signed in, theme switch and sign out.
import { FIELD_ROLES, useMe } from '../app';
import { NAV, type PageKey } from '../nav';
import ThemeToggle from './ThemeToggle.vue';

defineProps<{ title: string; current?: PageKey }>();
defineEmits<{ logout: [] }>();
const me = useMe();
</script>

<template>
  <header class="topbar">
    <h1>{{ title }}</h1>
    <nav v-if="!FIELD_ROLES.includes(me.role)" class="apps">
      <a v-for="n in NAV" :key="n.key" :href="n.href" :aria-current="n.key === current ? 'page' : undefined">{{ n.label }}</a>
    </nav>
    <span class="spacer" />
    <span id="whoami" class="muted">{{ me.name }} ({{ me.role }})</span>
    <slot name="actions" />
    <ThemeToggle />
    <button id="logout" type="button" @click="$emit('logout')">Sign out</button>
  </header>
</template>
