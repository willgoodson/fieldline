<script setup lang="ts">
// Next steps: the workflow transitions out of the job's stage. One main action leads (the first step that can run, or
// Book crew… while the job has no crew); steps that are waiting on something fold away with the reasons, and steps that
// abandon the job (Cancel, false alarm) sit quietly at the bottom and ask first. A step that only waits for fields asks
// for them in a dialog.
import { computed } from 'vue';
import { api, ifMatch } from '@/shared/api';
import { askFields, confirmDialog } from '@/shared/dialogs';
import { failureText, fieldsStepNeeds, stepFieldSpecs, type JsonSchema } from '@/shared/fields';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';
import { isCancelStep, type FullJob } from './util';

type Step = NonNullable<FullJob['transitions']>[number];
const props = defineProps<{ job: FullJob; schema: JsonSchema | null; booked: boolean }>();
const emit = defineEmits<{ changed: []; book: [] }>();

const steps = computed(() => props.job.transitions ?? []);
const runnable = (t: Step) => t.allowed || !!fieldsStepNeeds(t);
const main = computed(() => steps.value.filter((t) => !isCancelStep(t) && runnable(t)));
const waiting = computed(() => steps.value.filter((t) => !isCancelStep(t) && !runnable(t)));
const quiet = computed(() => steps.value.filter((t) => isCancelStep(t)));
/** Without a crew, booking one is the thing to do (it is usually what the blocked steps wait for). */
const bookLeads = computed(() => !props.booked && !main.value.length);

async function run(t: Step) {
  let input: Record<string, unknown> | undefined;
  const needs = fieldsStepNeeds(t);
  if (needs?.length) {
    const values = await askFields(t.name, stepFieldSpecs(needs, props.schema), { initial: props.job.customData, intro: 'These are saved on the job as part of this step.', okLabel: t.name });
    if (!values) return;
    input = values;
  } else if (isCancelStep(t)) {
    if (!(await confirmDialog({ title: `${t.name}?`, message: `${props.job.number} leaves the board.`, okLabel: t.name, cancelLabel: 'Keep job', danger: true }))) return;
  }
  try {
    await api.post('/jobs/{id}/transitions', { path: { id: props.job.id }, body: { transition: t.key, input }, headers: ifMatch(props.job.version) });
    toast(`${props.job.number}: ${t.name}`);
  } catch (err) {
    const stale = (err as { status?: number }).status === 412;
    toast(stale ? 'The job changed since you opened it. Showing the latest.' : describeError(err), 'err');
  }
  emit('changed');
}
const label = (t: Step) => (fieldsStepNeeds(t) ? `${t.name}…` : t.name);
</script>

<template>
  <section class="section next-steps">
    <h3>Next step</h3>
    <template v-if="steps.length || !booked">
      <div class="step-actions">
        <button v-if="bookLeads" class="primary" type="button" @click="emit('book')">Book crew…</button>
        <button v-for="(t, i) in main" :key="t.key" :class="{ primary: i === 0 && !bookLeads }" type="button" @click="run(t)">{{ label(t) }}</button>
        <button v-if="!booked && !bookLeads" type="button" @click="emit('book')">Book crew…</button>
      </div>
      <p v-for="t in main.filter((s) => fieldsStepNeeds(s))" :key="`n-${t.key}`" class="muted small">{{ t.name }} asks for: {{ t.failures.map((f) => failureText(f, schema)).join('; ') }}</p>
      <details v-if="waiting.length" class="waiting" :open="!main.length && booked">
        <summary class="muted small">{{ waiting.length === 1 ? `${waiting[0]!.name} is waiting` : `${waiting.length} steps are waiting` }}</summary>
        <ul class="why">
          <li v-for="t in waiting" :key="t.key"><strong>{{ t.name }}</strong>: {{ t.failures.map((f) => failureText(f, schema)).join('; ') }}</li>
        </ul>
      </details>
      <div v-if="quiet.length" class="quiet-steps">
        <button v-for="t in quiet" :key="t.key" class="small quiet danger" type="button" :disabled="!runnable(t)" :title="runnable(t) ? '' : t.failures.map((f) => failureText(f, schema)).join('; ')" @click="run(t)">{{ t.name }}…</button>
      </div>
    </template>
    <p v-else class="muted small">This job is finished.</p>
  </section>
</template>
