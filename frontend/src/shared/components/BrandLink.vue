<script setup lang="ts">
// The Fieldline name with its mark, top left of every page. It links to the person's home page (see homeFor in nav.ts);
// signed out, to "/", which sends them on to the sign-in. The mark takes its colours from the theme tokens.
defineProps<{ href?: string }>();
</script>

<template>
  <a class="brand" :href="href ?? '/'" aria-label="Fieldline home">
    <svg class="brand-mark" viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" focusable="false">
      <path class="brand-pin" d="M12 1.5c-4.1 0-7.4 3.2-7.4 7.2 0 5.1 7.4 10.3 7.4 10.3s7.4-5.2 7.4-10.3c0-4-3.3-7.2-7.4-7.2z" />
      <circle class="brand-dot" cx="12" cy="8.7" r="2.7" />
      <path class="brand-line" d="M4 22.2h16" />
    </svg>
    <span class="brand-name">Fieldline</span>
  </a>
</template>
