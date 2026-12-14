<script setup lang="ts">
// The top bar of every page: the Fieldline name (home), the page title, links between the pages, who is signed in,
// the theme switch and sign out. `bare` is the signed-out version: the name and the theme switch only.
import { computed, inject } from 'vue';
import { FIELD_ROLES, ME_KEY } from '../app';
import { NAV, homeFor, type PageKey } from '../nav';
import BrandLink from './BrandLink.vue';
import ThemeToggle from './ThemeToggle.vue';

defineProps<{ title?: string; current?: PageKey; bare?: boolean }>();
defineEmits<{ logout: [] }>();
const meRef = inject(ME_KEY, null);
const me = computed(() => meRef?.value ?? null);
const home = computed(() => (me.value ? homeFor(me.value.role) : '/'));
const showNav = computed(() => !!me.value && !FIELD_ROLES.includes(me.value.role));
</script>

<template>
  <header v-if="bare || !me" class="topbar bare">
    <BrandLink :href="home" />
    <span class="spacer" />
    <ThemeToggle />
  </header>
  <header v-else class="topbar">
    <BrandLink :href="home" />
    <h1 class="page-title">{{ title }}</h1>
    <nav v-if="showNav" class="apps" aria-label="Pages">
      <a v-for="n in NAV" :key="n.key" :href="n.href" :aria-current="n.key === current ? 'page' : undefined">{{ n.label }}</a>
    </nav>
    <span class="spacer" />
    <span id="whoami" class="muted">{{ me.name }} ({{ me.role }})</span>
    <slot name="actions" />
    <ThemeToggle />
    <button id="logout" type="button" @click="$emit('logout')">Sign out</button>
  </header>
</template>
