<script setup lang="ts">
import CardSection from '../CardSection.vue';
import type { FullJob, Job, JobListItem } from '../util';

defineProps<{ job: FullJob; parent: Job | null; children: JobListItem[] }>();
const href = (id: string) => `#job=${encodeURIComponent(id)}`;
</script>

<template>
  <CardSection title="Related jobs">
    <p v-if="!job.parentId && !children.length" class="muted">No parent or child jobs.</p>
    <p v-if="job.parentId">Part of <template v-if="parent"><a :href="href(parent.id)">{{ parent.number }}</a> {{ parent.title }}</template><code v-else>{{ job.parentId }}</code></p>
    <ul v-if="children.length" class="plain">
      <li v-for="c in children" :key="c.id"><a :href="href(c.id)">{{ c.number }}</a> {{ c.title }} <span class="chip stage" :class="`cat-${c.stage.category}`">{{ c.stage.name }}</span></li>
    </ul>
  </CardSection>
</template>
