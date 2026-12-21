<script setup lang="ts">
// The printed work order. It is always built while a job page is open, hidden on screen and the only thing printed
// (see the @media print rules in jobs.css), so "Print work order" is just window.print().
import { computed } from 'vue';
import { addressText, cap, fmtDateTime, fmtWindow, humanize } from '@/shared/format';
import { fieldsFromSchema, type FieldSpec, type JsonSchema } from '@/shared/fields';
import { crewName, departmentName, type JobType } from '@/shared/reference';
import { slaInfo, type Assignment, type FullJob } from './util';

export interface PrintNote { id: string; body: string | null; createdAt: string; visibility: string; author: { name?: string | null } }
const props = defineProps<{ job: FullJob; jt: JobType | null; assignments: Assignment[]; notes: PrintNote[]; printedAt: string }>();

const typeName = computed(() => props.jt?.name ?? cap(humanize(props.job.jobType)));
const dept = computed(() => departmentName(props.job.stage.department));
const booking = computed(() => props.assignments.filter((a) => ['scheduled', 'en_route', 'on_site'].includes(a.status)).sort((a, b) => a.windowStart.localeCompare(b.windowStart))[0]);
const specs = computed(() => (props.jt?.customFieldSchema ? fieldsFromSchema(props.jt.customFieldSchema as JsonSchema) : []));
const data = computed(() => props.job.customData as Record<string, unknown>);
const filled = computed(() => specs.value.filter((f) => data.value[f.name] !== undefined && data.value[f.name] !== null && data.value[f.name] !== ''));
// Every task, in the order they were made, with where each one stood when this was printed.
const tasks = computed(() => [...props.job.tasks].sort((a, b) => a.createdAt.localeCompare(b.createdAt)));
const notes = computed(() => props.notes.filter((n) => n.body));
const TASK_STATUS: Record<string, string> = { open: 'Open', in_progress: 'In progress', done: 'Done', cancelled: 'Cancelled' };
const sla = computed(() => slaInfo(props.job));

function show(f: FieldSpec, v: unknown): string {
  if (f.type === 'boolean') return v ? 'Yes' : 'No';
  if (f.type === 'datetime') return fmtDateTime(String(v));
  if (Array.isArray(v)) return `${v.length} item(s)`;
  if (typeof v === 'object') return JSON.stringify(v);
  return cap(humanize(String(v)));
}
</script>

<template>
  <Teleport to="body">
    <article id="work-order" class="work-order" aria-hidden="true">
      <header class="wo-head">
        <div><h1>Work order</h1><p>{{ typeName }} · {{ job.stage.name }}{{ dept ? ` (${dept})` : '' }}</p></div>
        <div class="wo-num"><strong>{{ job.number }}</strong><span>Printed {{ fmtDateTime(printedAt) }}</span></div>
      </header>
      <h2>{{ job.title }}</h2>
      <div class="wo-cols">
        <div>
          <h3>Site</h3>
          <p>{{ addressText(job.address) || 'No address' }}</p>
          <p v-if="job.location?.type === 'Point'" class="small">GPS {{ (job.location.coordinates as number[])[1]!.toFixed(5) }}, {{ (job.location.coordinates as number[])[0]!.toFixed(5) }}</p>
          <h3>Site contact</h3>
          <p v-if="job.siteContact" class="wo-contact">{{ [job.siteContact.name, job.siteContact.phone].filter(Boolean).join(' · ') || '—' }}<span v-if="job.siteContact.notes" class="block">Access: {{ job.siteContact.notes }}</span></p>
          <p v-else>—</p>
        </div>
        <div>
          <h3>Job</h3>
          <p>Priority: {{ cap(job.priority) }}<span v-if="sla" class="block">SLA due {{ fmtDateTime(sla.due) }}</span><span v-if="job.onHold" class="block">On hold: {{ job.openHoldTypes.map(humanize).join(', ') }}</span></p>
          <p v-if="job.externalRefs.length" class="small">Refs: {{ job.externalRefs.map((r) => `${r.system.toUpperCase()} ${r.externalId}`).join(' · ') }}</p>
          <h3>Crew</h3>
          <p v-if="booking">{{ crewName(booking.crewId) }}<span class="block">{{ fmtWindow(booking.windowStart, booking.windowEnd) }}</span></p>
          <p v-else>Not booked</p>
        </div>
      </div>
      <div v-if="job.description"><h3>Description</h3><p class="pre">{{ job.description }}</p></div>
      <div v-if="filled.length">
        <h3>Details</h3>
        <dl class="wo-kv"><template v-for="f in filled" :key="f.name"><dt>{{ f.label }}</dt><dd>{{ show(f, data[f.name]) }}</dd></template></dl>
      </div>
      <h3>Tasks<template v-if="tasks.length"> ({{ tasks.filter((t) => t.status === 'done').length }} of {{ tasks.filter((t) => t.status !== 'cancelled').length }} done)</template></h3>
      <table v-if="tasks.length" class="wo-table">
        <thead><tr><th /><th>Task</th><th>Department</th><th>Due</th><th>Status</th></tr></thead>
        <tbody>
          <tr v-for="t in tasks" :key="t.id" :class="{ struck: t.status === 'cancelled' }">
            <td><span class="box">{{ t.status === 'done' ? '✓' : '' }}</span></td>
            <td>{{ t.title }}</td>
            <td>{{ departmentName(t.department) }}</td>
            <td>{{ t.dueAt ? fmtDateTime(t.dueAt) : '—' }}</td>
            <td>{{ TASK_STATUS[t.status] ?? cap(humanize(t.status)) }}</td>
          </tr>
        </tbody>
      </table>
      <p v-else>No tasks.</p>
      <h3>Notes on the job<template v-if="notes.length"> ({{ notes.length }})</template></h3>
      <ol v-if="notes.length" class="wo-notes">
        <li v-for="n in notes" :key="n.id">
          <span class="small">{{ fmtDateTime(n.createdAt) }} · {{ n.author.name ?? 'Someone' }}{{ n.visibility === 'office' ? ' · office only' : '' }}</span>
          <p class="pre">{{ n.body }}</p>
        </li>
      </ol>
      <p v-else>No notes.</p>
      <h3>Work done</h3>
      <div class="wo-lines"><span /><span /><span /><span /></div>
      <div class="wo-times"><span>Arrived ________</span><span>Left ________</span></div>
      <div class="wo-sign">
        <div><span class="line" /><span>Technician signature</span></div>
        <div><span class="line" /><span>Date</span></div>
        <div><span class="line" /><span>Customer signature</span></div>
        <div><span class="line" /><span>Date</span></div>
      </div>
    </article>
  </Teleport>
</template>
