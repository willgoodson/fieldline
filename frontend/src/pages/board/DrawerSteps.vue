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
import { transitionMessage } from '@/shared/transitionToast';
import { isCancelStep, type FullJob } from './util';

type Step = NonNullable<FullJob['transitions']>[number];
const props = defineProps<{ job: FullJob; schema: JsonSchema | null; booked: boolean; canBook: boolean; canMove: boolean }>();
const emit = defineEmits<{ changed: []; book: [] }>();

const steps = computed(() => props.job.transitions ?? []);
const runnable = (t: Step) => t.allowed || !!fieldsStepNeeds(t);
/** The same order as the job page: steps that can run now first, then those that only need fields filled in. */
const main = computed(() => steps.value.filter((t) => !isCancelStep(t) && runnable(t)).sort((a, b) => Number(b.allowed) - Number(a.allowed)));
const waiting = computed(() => steps.value.filter((t) => !isCancelStep(t) && !runnable(t)));
const quiet = computed(() => steps.value.filter((t) => isCancelStep(t)));
/** Like the job page, only a step that can run right now is the main action. */
const lead = computed(() => (main.value[0]?.allowed ? main.value[0] : null));
/** Without a crew and with no step ready to run, booking one is the thing to do (it is usually what the steps wait for). */
const bookLeads = computed(() => props.canBook && !props.booked && !lead.value);

/** "Scheduled date and Crew lead": the fields a step asks for, as a list in words. */
const listWords = (xs: string[]) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);
const asksFor = (t: Step) => listWords(stepFieldSpecs(fieldsStepNeeds(t) ?? [], props.schema).map((f) => f.label));
/** Why a step can't run yet, in plain words ("Scheduled date filled in" rather than "Needs: Scheduled date"). */
const why = (t: Step) => t.failures.map((f) => failureText(f, props.schema).replace(/^Needs: (.*)$/, (_, x: string) => `needs ${listWords(x.split(', '))} filled in`)).join('; ');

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
    const { data } = await api.post('/jobs/{id}/transitions', { path: { id: props.job.id }, body: { transition: t.key, input }, headers: ifMatch(props.job.version) });
    toast(transitionMessage(props.job.number, t, data));
  } catch (err) {
    const stale = (err as { status?: number }).status === 412;
    toast(stale ? 'The job changed since you opened it. Showing the latest.' : describeError(err), 'err');
  }
  emit('changed');
}
/** A step held back only because the job has no map location: the job page has the editor for it. */
const needsLocation = (t: Step) => props.canMove && t.failures.some((f) => f.guard === 'hasLocation');
const locationHref = computed(() => `/workorders/#job=${encodeURIComponent(props.job.id)}&locate=1`);
const label = (t: Step) => (fieldsStepNeeds(t) ? `${t.name}…` : t.name);
</script>

<template>
  <section class="section next-steps">
    <h3>Next step</h3>
    <template v-if="steps.length || !booked">
      <template v-if="canMove || canBook">
        <div class="step-actions">
          <button v-if="bookLeads" class="primary" type="button" @click="emit('book')">Book crew…</button>
          <template v-if="canMove"><button v-for="t in main" :key="t.key" :class="{ primary: t === lead }" type="button" @click="run(t)">{{ label(t) }}</button></template>
          <button v-if="canBook && !booked && !bookLeads" type="button" @click="emit('book')">Book crew…</button>
        </div>
        <template v-if="canMove"><p v-for="t in main.filter((s) => fieldsStepNeeds(s))" :key="`n-${t.key}`" class="muted small">{{ t.name }} first asks you to fill in {{ asksFor(t) }}.</p></template>
      </template>
      <p v-else-if="main.length" class="muted small">Ready next: {{ main.map((t) => t.name).join(', ') }}.</p>
      <details v-if="waiting.length" class="waiting" :open="!main.length && booked">
        <summary class="muted small">{{ waiting.length === 1 ? `${waiting[0]!.name} is waiting` : `${waiting.length} steps are waiting` }}</summary>
        <ul class="why">
          <li v-for="t in waiting" :key="t.key"><strong>{{ t.name }}</strong>: {{ why(t) }}<template v-if="needsLocation(t)"> <a :href="locationHref">Add location…</a></template></li>
        </ul>
      </details>
      <div v-if="canMove && quiet.length" class="quiet-steps">
        <button v-for="t in quiet" :key="t.key" class="small quiet danger" type="button" :disabled="!runnable(t)" :title="runnable(t) ? '' : why(t)" @click="run(t)">{{ t.name }}…</button>
      </div>
    </template>
    <p v-else class="muted small">This job is finished.</p>
  </section>
</template>
