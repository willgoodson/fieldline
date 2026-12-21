<script setup lang="ts">
// The Auto / Light / Dark switch: a button that cycles through them (theme.ts). Each state has its own icon: a sun
// with an "A" for automatic, a sun for light, a moon for dark.
import { computed } from 'vue';
import { THEME_LABELS, cycleTheme, themePref } from '../theme';

const info = computed(() => THEME_LABELS[themePref.value]);
</script>

<template>
  <button
    id="theme-toggle" type="button" class="theme-toggle"
    :title="`${info.label}. Click to change.`" :aria-label="info.label" @click="cycleTheme"
  >
    <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <template v-if="themePref === 'dark'">
        <path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5Z" />
      </template>
      <template v-else>
        <circle cx="12" cy="12" :r="themePref === 'auto' ? 5.5 : 4" />
        <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
        <path v-if="themePref === 'auto'" d="M10 14.5l2-5 2 5M10.7 13h2.6" stroke-width="1.6" />
      </template>
    </svg>
  </button>
</template>
