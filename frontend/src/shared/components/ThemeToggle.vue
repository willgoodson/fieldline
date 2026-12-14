<script setup lang="ts">
// The Auto / Light / Dark switch: a small button that cycles through them (theme.ts).
import { computed } from 'vue';
import { THEME_LABELS, cycleTheme, themePref } from '../theme';

const info = computed(() => THEME_LABELS[themePref.value]);
</script>

<template>
  <button
    id="theme-toggle" type="button" class="theme-toggle"
    :title="`${info.label}. Click to change.`" :aria-label="info.label" @click="cycleTheme"
  >{{ info.glyph }}</button>
</template>

