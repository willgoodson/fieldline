<script setup lang="ts">
// A titled card on the job page.
defineProps<{ title: string }>();
</script>

<template>
  <section class="card-section" :aria-label="title">
    <h3>{{ title }}</h3>
    <slot />
  </section>
</template>
