<script setup lang="ts">
// One job on the board: in the queue (draggable, with Book crew…) or as a booking in a crew's day.
import { computed } from 'vue';
import { fmtDateTime, humanize } from '@/shared/format';
import { fmtTime, slaInfo, type CardJob, type ScheduleItem } from './util';

const props = defineProps<{ job: CardJob; assignment?: ScheduleItem; selected: boolean }>();
const emit = defineEmits<{ open: [jobId: string]; book: [job: CardJob] }>();

const stageName = computed(() => (typeof props.job.stage === 'string' ? props.job.stage : props.job.stage.name));
const sla = computed(() => slaInfo(props.job));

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
    class="card" :class="[`prio-${job.priority}`, { selected }]" tabindex="0" draggable="true" :data-job-id="job.id"
    @click="emit('open', job.id)" @keydown.enter="emit('open', job.id)" @dragstart="dragStart" @dragend="dragEnd"
  >
    <div class="top">
      <span>{{ job.number }}</span>
      <span v-if="assignment" class="when">{{ fmtTime(new Date(assignment.windowStart)) }}–{{ fmtTime(new Date(assignment.windowEnd)) }}</span>
    </div>
    <div class="title" :title="job.title">{{ job.title }}</div>
    <div class="meta">
      <span class="chip">{{ humanize(stageName) }}</span>
      <span v-if="job.onHold" class="chip hold">on hold</span>
      <span v-if="sla" class="chip sla" :class="sla.cls" :title="`SLA due ${fmtDateTime(sla.due)}`">{{ sla.text }}</span>
      <span v-if="assignment && assignment.status !== 'scheduled'" class="chip" :class="`status-${assignment.status}`">{{ humanize(assignment.status) }}</span>
      <span v-if="!assignment && job.jobType">{{ humanize(job.jobType) }}</span>
    </div>
    <button v-if="!assignment" class="small book" type="button" @click.stop="emit('book', job)">Book crew…</button>
  </li>
</template>
