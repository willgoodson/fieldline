<script setup lang="ts">
// Next step: the workflow transitions out of the job's stage as buttons (the first ready one is the page's primary
// action), then the ones still blocked with why. A step that only waits for fields asks for them in a dialog.
import { computed } from 'vue';
import { api, ifMatch } from '@/shared/api';
import { askFields } from '@/shared/dialogs';
import { failureText, fieldsStepNeeds, stepFieldSpecs, type JsonSchema } from '@/shared/fields';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';
import { transitionMessage } from '@/shared/transitionToast';
import CardSection from '../CardSection.vue';
import { type Abilities, type FullJob } from '../util';

const props = defineProps<{ job: FullJob; can: Abilities; schema: JsonSchema }>();
const emit = defineEmits<{ changed: []; 'add-location': [] }>();

type Step = FullJob['transitions'][number];
const needs = (t: Step) => fieldsStepNeeds(t);
const runnable = (t: Step) => props.can.transition && (t.allowed || !!needs(t));
/** A step that ends the job early (cancel) is a quiet red link under the others, so it is never the obvious button. */
const isCancel = (t: Step) => /cancel|abandon|void/i.test(t.key);
/** Steps the person can take now that move the job on, the ones ready to go first. */
const forward = computed(() => props.job.transitions.filter((t) => runnable(t) && !isCancel(t)).sort((a, b) => Number(b.allowed) - Number(a.allowed)));
const ending = computed(() => props.job.transitions.filter((t) => runnable(t) && isCancel(t)));
const waiting = computed(() => props.job.transitions.filter((t) => !runnable(t)));
/** Checks about who is asking rather than about the job. A step blocked by one of these is simply not this person's to take. */
const ACCESS_GUARDS = ['scope', 'role', 'org', 'department'];
const notMine = (t: Step) => !props.can.transition || t.allowed || t.failures.some((f) => ACCESS_GUARDS.includes(f.guard));
const why = (t: Step) => (notMine(t) ? 'Not available to you' : t.failures.map((f) => failureText(f, props.schema)).join('; '));

/** A step held back only by the job having no map location: the fix is on this page, so offer it right there. */
const needsLocation = (t: Step) => props.can.editJob && !notMine(t) && t.failures.some((f) => f.guard === 'hasLocation');

async function run(t: Step) {
  let input: Record<string, unknown> | undefined;
  const missing = needs(t);
  if (missing?.length) {
    const values = await askFields(isCancel(t) ? `${t.name} this job` : t.name, stepFieldSpecs(missing, props.schema), { initial: props.job.customData, intro: 'These are saved on the job as part of this step.', okLabel: isCancel(t) ? `${t.name} job` : t.name });
    if (!values) return;
    input = values;
  }
  try {
    const { data } = await api.post('/jobs/{id}/transitions', { path: { id: props.job.id }, body: { transition: t.key, input }, headers: ifMatch(props.job.version) });
    toast(transitionMessage(props.job.number, t, data));
  } catch (err) {
    toast(failedText(err), 'err');
  }
  emit('changed');
}
const failedText = (err: unknown) => ((err as { status?: number }).status === 412 ? 'Someone changed this job while you had it open. Showing the latest; please try again.' : describeError(err));
</script>

<template>
  <CardSection title="Next step">
    <p v-if="!job.transitions.length" class="muted">{{ ['done', 'cancelled'].includes(job.stage.category) ? 'This job is finished.' : 'No steps lead out of this stage.' }}</p>
    <template v-else>
      <div v-if="forward.length" class="step-actions">
        <button
          v-for="(t, i) in forward" :key="t.key" type="button" :class="{ primary: i === 0 && t.allowed }"
          :title="needs(t) ? t.failures.map((f) => failureText(f, schema)).join('; ') : undefined" @click="run(t)"
        >{{ needs(t) ? `${t.name}…` : t.name }}</button>
      </div>
      <ul v-if="waiting.length" class="steps-waiting">
        <li v-for="t in waiting" :key="t.key">
          <strong>{{ t.name }}</strong>
          <span class="muted">{{ why(t) }}</span>
          <button v-if="needsLocation(t)" type="button" class="small" @click="emit('add-location')">Add location…</button>
        </li>
      </ul>
      <p v-if="ending.length" class="step-ending">
        <button v-for="t in ending" :key="t.key" type="button" class="link-button danger small" @click="run(t)">{{ needs(t) ? `${t.name}…` : t.name }}</button>
      </p>
    </template>
  </CardSection>
</template>
