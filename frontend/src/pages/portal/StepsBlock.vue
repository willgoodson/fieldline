<script setup lang="ts">
// Workflow steps for this login, with the holds on the job and "Can't finish…".
import { computed } from 'vue';
import { failureText, fieldsStepNeeds, type GuardFailure, type JsonSchema } from '@/shared/fields';
import { humanize } from '@/shared/format';
import { liftHold, reportProblem, runTransition } from './actions';
import { myTransitions } from './flow';
import type { QueuedCommand } from './offline';
import { state } from './store';
import type { FullJob } from './types';

const props = defineProps<{ job: FullJob; schema: JsonSchema | null | undefined; queued: QueuedCommand[] }>();
const holds = computed(() => props.job.holds.filter((h) => h.open));
const closed = computed(() => ['done', 'cancelled'].includes(props.job.stage.category));
const steps = computed(() => myTransitions(props.job).map((t) => {
  const needs = fieldsStepNeeds({ allowed: t.allowed, failures: t.failures as GuardFailure[] });
  return {
    t, onlyInput: !!needs, can: t.allowed || !!needs,
    queued: props.queued.some((c) => c.type === 'transition' && c.payload?.transition === t.key),
    why: t.failures.map((f) => failureText(f as GuardFailure, props.schema)),
  };
}));
</script>

<template>
  <section class="card-block">
    <header>
      <h3>Workflow steps</h3>
      <button v-if="!closed" type="button" class="small" @click="reportProblem(job)">Report a problem…</button>
    </header>
    <div v-for="h in holds" :key="h.id" class="blocker hold-row">
      <span>On hold: {{ humanize(h.type) }}{{ h.reason ? ` (${h.reason})` : '' }}</span>
      <button v-if="h.createdBy === state.me?.clientId" type="button" class="small" @click="liftHold(job, h)">Clear hold</button>
    </div>
    <div v-if="steps.length" class="steps">
      <div v-for="s in steps" :key="s.t.key" class="transition" :class="{ allowed: s.t.allowed }">
        <strong>{{ s.t.name }}</strong>
        <button v-if="s.queued" class="big" type="button" disabled>Saved · waiting for signal</button>
        <button v-else-if="s.can" class="primary big" type="button" @click="runTransition(job, s.t, schema)">{{ s.onlyInput ? `${s.t.name}…` : s.t.name }}</button>
        <ul v-else class="why">
          <li class="muted">Not yet:</li>
          <li v-for="(w, i) in s.why" :key="i">{{ w }}</li>
        </ul>
        <p v-if="s.onlyInput && !s.queued" class="muted small">{{ s.why.join('; ') }}</p>
      </div>
    </div>
    <p v-else class="empty">No workflow step for you here yet. The next step card above says what to do.</p>
  </section>
</template>
