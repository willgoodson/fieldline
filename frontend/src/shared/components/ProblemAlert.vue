<script setup lang="ts">
// Shows an API error (problem+json) as one readable line, including why a guarded step is blocked.
import { computed } from 'vue';
import { describeError } from '../problem';

const props = defineProps<{ error: unknown }>();
const text = computed(() => (props.error ? describeError(props.error) : ''));
</script>

<template>
  <p v-if="text" class="error" role="alert">{{ text }}</p>
</template>
