<script setup lang="ts">
// A titled card on the job page. The optional `actions` slot sits at the right of the title (a quiet "Edit" and the like).
defineProps<{ title: string }>();
</script>

<template>
  <section class="card-section" :aria-label="title">
    <div v-if="$slots.actions" class="card-head"><h3>{{ title }}</h3><div class="card-actions"><slot name="actions" /></div></div>
    <h3 v-else>{{ title }}</h3>
    <slot />
  </section>
</template>
