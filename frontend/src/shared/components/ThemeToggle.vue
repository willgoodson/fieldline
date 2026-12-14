<script setup lang="ts">
// The Auto / Light / Dark switch: a small button that cycles through them (theme.ts).
import { computed } from 'vue';
import { THEME_LABELS, cycleTheme, themePref } from '../theme';

defineProps<{ floating?: boolean }>();
const info = computed(() => THEME_LABELS[themePref.value]);
</script>

<template>
  <button
    id="theme-toggle" type="button" class="theme-toggle" :class="{ floating }"
    :title="`${info.label}. Click to change.`" :aria-label="info.label" @click="cycleTheme"
  >{{ info.glyph }}</button>
</template>

<style scoped>
.floating { position: fixed; top: 10px; right: 10px; }
</style>
