<script setup lang="ts">
import { fmtDateTime } from '@/shared/format';
import CardSection from '../CardSection.vue';
import type { FullJob } from '../util';

defineProps<{ refs: FullJob['externalRefs'] }>();
</script>

<template>
  <CardSection title="External records">
    <ul v-if="refs.length" class="plain">
      <li v-for="r in refs" :key="`${r.system}:${r.externalId}`">
        <span class="chip">{{ r.system }}</span>{{ ' ' }}<code>{{ r.externalId }}</code>
        <span class="muted small block">Synced {{ fmtDateTime(r.syncedAt) }}</span>
      </li>
    </ul>
    <p v-else class="muted">Not linked to other systems.</p>
  </CardSection>
</template>
