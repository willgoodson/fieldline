<script setup lang="ts">
import CardSection from '../CardSection.vue';
import type { FullJob } from '../util';

defineProps<{ contact: FullJob['siteContact'] }>();
</script>

<template>
  <CardSection title="Site contact">
    <dl v-if="contact" class="kv">
      <dt>Name</dt><dd>{{ contact.name ?? '—' }}</dd>
      <dt>Phone</dt><dd><a v-if="contact.phone" :href="`tel:${contact.phone.replace(/[^\d+]/g, '')}`">{{ contact.phone }}</a><template v-else>—</template></dd>
      <dt>Access</dt><dd class="pre">{{ contact.notes ?? '—' }}</dd>
    </dl>
    <p v-else class="muted">No site contact.</p>
  </CardSection>
</template>
