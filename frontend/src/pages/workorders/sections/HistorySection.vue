<script setup lang="ts">
import { computed, ref } from 'vue';
import CardSection from '../CardSection.vue';
import { describeEvent, eventWho } from '../history';
import type { JobEvent } from '../util';

const STEP = 20;
const props = defineProps<{ events: JobEvent[] | null }>();
const shown = ref(STEP);
const recent = computed(() => [...(props.events ?? [])].reverse());
</script>

<template>
  <CardSection v-if="events === null" title="History"><p class="muted">History could not be loaded.</p></CardSection>
  <CardSection v-else :title="`History (${events.length})`">
    <ol v-if="recent.length" class="history">
      <li v-for="e in recent.slice(0, shown)" :key="e.id">
        <span class="muted small">{{ eventWho(e) }}</span>
        <span class="block">{{ describeEvent(e) }}</span>
      </li>
    </ol>
    <p v-else class="empty">No history yet.</p>
    <button v-if="shown < recent.length" type="button" class="small" @click="shown += STEP * 2">Show older entries ({{ recent.length - shown }})</button>
  </CardSection>
</template>
