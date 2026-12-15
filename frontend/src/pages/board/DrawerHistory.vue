<script setup lang="ts">
// The last 30 events on the job, newest first. Event payloads differ per type and are not in the contract, hence the loose shape.
import { computed } from 'vue';
import type { Answer } from '@/shared/api';
import { fmtDateTime, humanize } from '@/shared/format';

type Ev = Answer<'/jobs/{id}/history', 'get'>['events'][number];
interface Named { name?: string }
interface Data {
  transition?: string; from?: string | Named; to?: string | Named; changes?: Record<string, unknown>;
  hold?: { type?: string; reason?: string }; actor?: Named;
}
const props = defineProps<{ events: Ev[] }>();
const recent = computed(() => props.events.slice(-30).reverse());
const nm = (x: string | Named | undefined) => (typeof x === 'object' ? x?.name : x) ?? '';

function describe(e: Ev): string {
  const d = (e.data ?? {}) as Data;
  switch (e.type) {
    case 'job.stage_changed': return `${humanize(d.transition ?? 'moved')}: ${humanize(nm(d.from))} → ${humanize(nm(d.to))}`;
    case 'job.created': return 'Created';
    case 'job.updated': return `Edited ${Object.keys(d.changes ?? {}).map(humanize).join(', ')}`;
    case 'hold.added': return `Hold added: ${humanize(d.hold?.type)}${d.hold?.reason ? ` (${d.hold.reason})` : ''}`;
    case 'hold.cleared': return `Hold cleared: ${humanize(d.hold?.type)}`;
    default: return humanize(e.type.replace('.', ' '));
  }
}
const who = (e: Ev) => ((e.data ?? {}) as Data).actor?.name ?? 'system';
</script>

<template>
  <section class="section history">
    <ol v-if="recent.length" class="timeline">
      <li v-for="(e, i) in recent" :key="i"><span>{{ describe(e) }}</span><span class="muted small">{{ fmtDateTime(e.time) }} · {{ who(e) }}</span></li>
    </ol>
    <p v-else class="muted small">No history yet.</p>
    <p v-if="events.length > recent.length" class="muted small">Showing the latest {{ recent.length }} of {{ events.length }}. The full job page has the rest.</p>
  </section>
</template>
