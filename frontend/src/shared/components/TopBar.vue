<script setup lang="ts">
// The top bar of every page: the Fieldline name (home), the page title, links between the pages, who is signed in,
// the theme switch and sign out. `bare` is the signed-out version: the name and the theme switch only.
import { computed, inject } from 'vue';
import { FIELD_ROLES, ME_KEY } from '../app';
import { cap, humanize } from '../format';
import { NAV, homeFor, type PageKey } from '../nav';
import BrandLink from './BrandLink.vue';
import ThemeToggle from './ThemeToggle.vue';

defineProps<{ title?: string; current?: PageKey; bare?: boolean }>();
defineEmits<{ logout: [] }>();
const meRef = inject(ME_KEY, null);
const me = computed(() => meRef?.value ?? null);
const home = computed(() => (me.value ? homeFor(me.value.role) : '/'));
const roleText = computed(() => (me.value ? cap(humanize(me.value.role)) : ''));
/** Only the pages this person can use; field roles live in the Field app and get no page links. */
const links = computed(() => (me.value && !FIELD_ROLES.includes(me.value.role) ? NAV.filter((n) => n.canUse(me.value!)) : []));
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
    <nav v-if="links.length > 1" class="apps" aria-label="Pages">
      <a v-for="n in links" :key="n.key" :href="n.href" :aria-current="n.key === current ? 'page' : undefined">{{ n.label }}</a>
    </nav>
    <span class="spacer" />
    <!-- On phones only the name shows; the role stays in the tooltip and for screen readers. -->
    <span id="whoami" class="muted" :title="`${me.name} · ${roleText}`">
      <span class="who-name">{{ me.name }}</span><span class="who-role"> · {{ roleText }}</span>
    </span>
    <slot name="actions" />
    <ThemeToggle />
    <button id="logout" type="button" @click="$emit('logout')">Sign out</button>
  </header>
</template>

<style>
/* The page links get the same focus ring as every other control. */
.apps a { display: inline-flex; align-items: center; min-height: 32px; }
/* On touch the links are 44px tall, like the buttons beside them; the bar's own padding stays small so it is not bulkier. */
@media (pointer: coarse) { .apps a { min-height: var(--tap-min); padding: 0 var(--space-1); } .topbar > button { min-height: var(--tap-min); } }
.apps a:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
</style>
