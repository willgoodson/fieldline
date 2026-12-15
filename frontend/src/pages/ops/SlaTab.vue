<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { api, type Answer } from '@/shared/api';
import { cap, fmtDateTime, humanize } from '@/shared/format';
import { departmentName, jobTypeName, loadReference, stages } from '@/shared/reference';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';
import DueBadge from './DueBadge.vue';

type AtRisk = Answer<'/reports/sla/at-risk', 'get'>['items'];
type Summary = Answer<'/reports/sla', 'get'>['items'];
type GroupBy = 'department' | 'stage' | 'jobType';

const props = defineProps<{ active: boolean; refresh: number }>();

const hours = ref(8);
const days = ref(30);
const groupBy = ref<GroupBy>('department');
const atRisk = ref<AtRisk | null>(null);
const summary = ref<Summary | null>(null);
const updated = ref('');
const GROUP_LABEL: Record<GroupBy, string> = { department: 'Department', stage: 'Stage', jobType: 'Job type' };

async function loadAtRisk() {
  atRisk.value = (await api.get('/reports/sla/at-risk', { query: { withinHours: hours.value } })).data.items;
}

async function loadSummary() {
  const from = new Date(Date.now() - days.value * 86_400_000).toISOString();
  summary.value = (await api.get('/reports/sla', { query: { groupBy: groupBy.value, from } })).data.items;
}

async function run(...loads: (() => Promise<void>)[]) {
  try { await Promise.all(loads.map((l) => l())); } catch (err) { toast(describeError(err), 'err'); }
}

async function load() {
  await run(loadAtRisk, loadSummary);
  updated.value = `Updated ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
}

watch(() => [props.active, props.refresh], () => { if (props.active) void load(); });
watch(hours, () => run(loadAtRisk));
watch([days, groupBy], () => run(loadSummary));

// The tab re-reads itself every 60 s, but only while the page is visible.
let timer: ReturnType<typeof setInterval> | undefined;
onMounted(() => {
  if (props.active) void load();
  timer = setInterval(() => { if (document.visibilityState === 'visible' && props.active) void load(); }, 60_000);
});
onBeforeUnmount(() => clearInterval(timer));

// Names, not keys: departments and job types from the reference lists, stages from the workflows (a key shared by
// several workflows with different names shows all of them).
void loadReference();
const stageLabel = (key: string): string => {
  const names = [...new Set(stages.value.filter((s) => s.key === key).map((s) => s.name))];
  return names.length ? names.join(' / ') : cap(humanize(key));
};
const priorityLabel = (p: string): string => cap(humanize(p));
const groupLabel = (key: string): string => (groupBy.value === 'department' ? departmentName(key) : groupBy.value === 'stage' ? stageLabel(key) : jobTypeName(key));
const hrs = (h: number | null) => (h === null ? '—' : h < 1 ? `${Math.round(h * 60)} min` : `${h.toFixed(1)} h`);
</script>

<template>
  <section data-panel="sla">
    <p id="sla-updated" class="muted small">{{ updated }}</p>
    <div class="card-block">
      <div class="block-head">
        <h2>Due soon or overdue</h2>
        <label class="inline small">Within
          <select id="risk-hours" v-model.number="hours"><option :value="2">2 h</option><option :value="8">8 h</option><option :value="24">24 h</option><option :value="72">3 days</option></select>
        </label>
      </div>
      <p class="muted small">Open work whose stage SLA runs out in the window, most urgent first. Jobs on hold have their clock stopped and are listed last.</p>
      <div id="at-risk">
        <p v-if="atRisk && !atRisk.length" class="empty">Nothing is due in the next {{ hours }} hours.</p>
        <table v-else-if="atRisk" class="grid stack-table">
          <thead><tr><th>Job</th><th>Stage</th><th>Department</th><th>Priority</th><th>Due</th><th>Status</th></tr></thead>
          <tbody>
            <tr v-for="i in atRisk" :key="i.jobId">
              <td><a :href="`/board/?job=${encodeURIComponent(i.jobId)}`"><strong>{{ i.number }}</strong></a><div class="muted small">{{ i.title }}</div></td>
              <td data-label="Stage">{{ stageLabel(i.stage) }}<div class="muted small">since {{ fmtDateTime(i.inStageSince) }}</div></td>
              <td data-label="Department">{{ i.department ? departmentName(i.department) : '—' }}</td>
              <td data-label="Priority">{{ priorityLabel(i.priority) }}</td>
              <td data-label="Due">{{ fmtDateTime(i.slaDueAt) }}</td>
              <td class="num"><DueBadge :minutes-left="i.minutesLeft" :paused="i.paused" :open-hold-types="i.openHoldTypes" /></td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
    <div class="card-block">
      <div class="block-head">
        <h2>Performance</h2>
        <span class="controls small">
          <label class="inline">Last <select id="sla-days" v-model.number="days"><option :value="7">7 days</option><option :value="30">30 days</option><option :value="90">90 days</option></select></label>
          <label class="inline">by <select id="sla-group" v-model="groupBy"><option value="department">department</option><option value="stage">stage</option><option value="jobType">job type</option></select></label>
        </span>
      </div>
      <p class="muted small">Stage stints that ended in the period. Working time leaves out time on hold. Breach rate counts only stages that have an SLA.</p>
      <div id="sla-summary">
        <p v-if="summary && !summary.length" class="empty">No stage finished in this period.</p>
        <table v-else-if="summary" class="grid stack-table">
          <thead>
            <tr>
              <th>{{ GROUP_LABEL[groupBy] }}</th><th class="num">Stints</th><th class="num">Breached</th><th class="num">Breach rate</th>
              <th class="num">Median working time</th><th class="num">90th percentile</th><th class="num">Avg on hold</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="i in summary" :key="i.key">
              <td><strong>{{ groupLabel(i.key) }}</strong></td>
              <td class="num" data-label="Stints">{{ i.stints }}</td>
              <td class="num" data-label="Breached">{{ i.withSla ? `${i.breached} of ${i.withSla}` : '—' }}</td>
              <td class="num" data-label="Breach rate">
                <span v-if="i.breachRate === null" class="muted">no SLA</span>
                <span v-else class="rate"><span class="bar"><span :style="{ width: `${Math.round(i.breachRate * 100)}%` }" /></span>{{ Math.round(i.breachRate * 100) }}%</span>
              </td>
              <td class="num" data-label="Median working time">{{ hrs(i.medianWorkingHours) }}</td>
              <td class="num" data-label="90th percentile">{{ hrs(i.p90WorkingHours) }}</td>
              <td class="num" data-label="Avg on hold">{{ hrs(i.avgHoursOnHold) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  </section>
</template>
