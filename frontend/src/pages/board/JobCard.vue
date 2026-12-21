<script setup lang="ts">
// One job on the board: in the queue (draggable, with Book crew…) or as a booking in a crew's day.
// Calm by default: the title leads, the number and type sit quietly underneath, and a chip only appears when something
// needs attention (overdue, due soon, on hold, crew on the way).
import { computed } from 'vue';
import { cap, fmtDateTime, humanize } from '@/shared/format';
import { typeLabel } from './labels';
import { fmtTime, slaInfo, type CardJob, type ScheduleItem } from './util';

const props = defineProps<{ job: CardJob; assignment?: ScheduleItem; selected: boolean; canWrite: boolean }>();
const emit = defineEmits<{ open: [jobId: string]; book: [job: CardJob]; move: [item: ScheduleItem] }>();

const stageName = computed(() => (typeof props.job.stage === 'string' ? props.job.stage : props.job.stage.name));
const sla = computed(() => slaInfo(props.job));
/** Only an SLA that is close or past is worth a chip; the rest is in the tooltip and the drawer. */
const slaFlag = computed(() => (sla.value && sla.value.cls ? sla.value : null));
const holdText = computed(() => {
  if (!props.job.onHold) return '';
  const types = props.job.openHoldTypes ?? [];
  return types.length === 1 ? cap(humanize(types[0])) : types.length > 1 ? `${types.length} holds` : 'On hold';
});
/** The number's last part ("#000123") is enough to tell jobs apart at a glance; the full number is in the tooltip. */
const shortNumber = computed(() => `#${props.job.number.split('-').at(-1)}`);
const tip = computed(() => [
  `${props.job.number} · ${props.job.title}`,
  `${cap(humanize(stageName.value))}${props.job.jobType ? ` · ${typeLabel(props.job.jobType)}` : ''} · ${cap(props.job.priority)} priority`,
  sla.value ? `SLA due ${fmtDateTime(sla.value.due)} (${sla.value.text})` : '',
].filter(Boolean).join('\n'));

function dragStart(e: DragEvent) {
  const a = props.assignment;
  e.dataTransfer?.setData('application/json', JSON.stringify(a ? { kind: 'assignment', id: a.id } : { kind: 'job', jobId: props.job.id }));
  if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
  (e.currentTarget as HTMLElement).classList.add('dragging');
}
function dragEnd(e: DragEvent) {
  (e.currentTarget as HTMLElement).classList.remove('dragging');
}
</script>

<template>
  <li
    class="card" :class="[`prio-${job.priority}`, { selected, booking: !!assignment, held: job.onHold }]" tabindex="0" :draggable="canWrite"
    :data-job-id="job.id" :title="tip" :aria-label="`${job.number}: ${job.title}`"
    @click="emit('open', job.id)" @keydown.enter.self="emit('open', job.id)" @dragstart="dragStart" @dragend="dragEnd"
  >
    <div v-if="assignment" class="when">{{ fmtTime(new Date(assignment.windowStart)) }}–{{ fmtTime(new Date(assignment.windowEnd)) }}</div>
    <div class="title">{{ job.title }}</div>
    <div class="sub">
      <template v-if="job.priority === 'emergency' || job.priority === 'high'"><span class="prio-label">{{ cap(job.priority) }}</span><span class="sep"> · </span></template>
      <span class="num">{{ shortNumber }}</span>
      <span v-if="!assignment && job.jobType" class="type"> · {{ typeLabel(job.jobType) }}</span>
    </div>
    <div v-if="slaFlag || holdText || (assignment && assignment.status !== 'scheduled')" class="flags">
      <span v-if="slaFlag" class="chip sla" :class="slaFlag.cls">{{ slaFlag.text }}</span>
      <span v-if="holdText" class="chip hold">{{ holdText }}</span>
      <span v-if="assignment && assignment.status !== 'scheduled'" class="chip" :class="`status-${assignment.status}`">{{ cap(humanize(assignment.status)) }}</span>
    </div>
    <button v-if="canWrite && !assignment" class="small book" type="button" :aria-label="`Book a crew for ${job.number}`" @click.stop="emit('book', job)">Book crew…</button>
    <button v-else-if="canWrite && assignment && assignment.status === 'scheduled'" class="small book move" type="button" :aria-label="`Move booking for ${job.number}`" @click.stop="emit('move', assignment)">Move…</button>
  </li>
</template>
