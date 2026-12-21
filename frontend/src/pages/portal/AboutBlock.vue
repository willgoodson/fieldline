<script setup lang="ts">
// What the office wrote: the job notes, why it came back (if it did), the job's details, and its recent history.
import { computed } from 'vue';
import { fieldsFromSchema, type JsonSchema } from '@/shared/fields';
import { fmtDateTime, humanize } from '@/shared/format';
import type { FullJob, JobEvent } from './types';

const props = defineProps<{
  job: FullJob; schema: JsonSchema | null | undefined; history: JobEvent[];
  /** brief: what the office wrote for the crew (why it came back, the job notes); rest: the job's fields and history. */
  part?: 'brief' | 'rest';
}>();
const brief = computed(() => props.part !== 'rest');
const rest = computed(() => props.part !== 'brief');

// Fields worth showing a tech up front: why the work came back, and how it should be done.
const BACK_NOTES = ['qa_rejection_reason', 'review_notes', 'qa_notes', 'rejection_reason'];
const BACK_LABELS: Record<string, string> = { qa_rejection_reason: 'QA sent this back', review_notes: 'Review notes', qa_notes: 'QA notes', rejection_reason: 'Sent back' };

const specs = computed(() => (props.schema ? fieldsFromSchema(props.schema) : []));
const label = (k: string) => specs.value.find((f) => f.name === k)?.label ?? humanize(k);
function show(k: string, v: unknown): string {
  const f = specs.value.find((x) => x.name === k);
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  if (f?.type === 'datetime') return fmtDateTime(String(v));
  if (f?.type === 'enum') return humanize(String(v));
  if (typeof v === 'object') return Array.isArray(v) ? `${v.length} item(s)` : '…';
  return String(v);
}
const cd = computed(() => props.job.customData ?? {});
const back = computed(() => BACK_NOTES.filter((k) => cd.value[k]).map((k) => ({ key: k, label: `${BACK_LABELS[k] ?? label(k)}: `, text: String(cd.value[k]) })));
const details = computed(() => Object.entries(cd.value).filter(([k, v]) => !BACK_NOTES.includes(k) && v !== null && v !== '' && k !== 'cancel_reason'));
const recent = computed(() => props.history.filter((e) => ['job.stage_changed', 'hold.added', 'hold.cleared', 'job.created'].includes(e.type)).slice(-5).reverse());
type EventData = { transition?: string; to?: string; hold?: { type?: string; reason?: string }; actor?: { name?: string } };
function what(e: JobEvent): string {
  const d = (e.data ?? {}) as EventData;
  if (e.type === 'job.stage_changed') return `${humanize(d.transition)} → ${humanize(d.to)}`;
  if (e.type === 'hold.added') return `On hold: ${humanize(d.hold?.type)}${d.hold?.reason ? ` (${d.hold.reason})` : ''}`;
  if (e.type === 'hold.cleared') return `Hold lifted: ${humanize(d.hold?.type)}`;
  return 'Job created';
}
const who = (e: JobEvent) => ((e.data ?? {}) as EventData).actor?.name ?? 'system';
const any = computed(() => !!((brief.value && (props.job.description || back.value.length)) || (rest.value && (details.value.length || recent.value.length))));
</script>

<template>
  <section v-if="any" class="card-block">
    <header><h3>{{ part === 'brief' ? 'From the office' : 'About this job' }}</h3></header>
    <template v-if="brief">
      <div v-for="b in back" :key="b.key" class="blocker"><strong>{{ b.label }}</strong>{{ b.text }}</div>
      <p v-if="job.description" class="job-notes">{{ job.description }}</p>
    </template>
    <dl v-if="rest && details.length" class="kv">
      <template v-for="[k, v] in details" :key="k"><dt>{{ label(k) }}</dt><dd>{{ show(k, v) }}</dd></template>
    </dl>
    <details v-if="rest && recent.length">
      <summary class="muted small">Recent history</summary>
      <ul class="history">
        <li v-for="e in recent" :key="e.sequence"><span class="muted small">{{ fmtDateTime(e.time) }} · {{ who(e) }}: </span>{{ what(e) }}</li>
      </ul>
    </details>
  </section>
</template>
