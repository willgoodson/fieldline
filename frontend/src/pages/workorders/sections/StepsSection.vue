<script setup lang="ts">
// Next steps: the workflow transitions out of the job's stage, with why a blocked one is blocked. A step that only
// waits for fields asks for them in a dialog.
import { api, ifMatch } from '@/shared/api';
import { askFields } from '@/shared/dialogs';
import { failureText, fieldsStepNeeds, stepFieldSpecs, type JsonSchema } from '@/shared/fields';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';
import CardSection from '../CardSection.vue';
import { type Abilities, type FullJob } from '../util';

const props = defineProps<{ job: FullJob; can: Abilities; schema: JsonSchema }>();
const emit = defineEmits<{ changed: [] }>();

type Step = FullJob['transitions'][number];
const needs = (t: Step) => fieldsStepNeeds(t);
const runnable = (t: Step) => props.can.transition && (t.allowed || !!needs(t));

async function run(t: Step) {
  let input: Record<string, unknown> | undefined;
  const missing = needs(t);
  if (missing?.length) {
    const values = await askFields(t.name, stepFieldSpecs(missing, props.schema), { initial: props.job.customData, intro: 'These are saved on the job as part of this step.', okLabel: t.name });
    if (!values) return;
    input = values;
  }
  try {
    await api.post('/jobs/{id}/transitions', { path: { id: props.job.id }, body: { transition: t.key, input }, headers: ifMatch(props.job.version) });
    toast(`${props.job.number}: ${t.name}`);
  } catch (err) {
    toast(failedText(err), 'err');
  }
  emit('changed');
}
const failedText = (err: unknown) => ((err as { status?: number }).status === 412 ? 'Someone changed this job while you had it open. Showing the latest; please try again.' : describeError(err));
</script>

<template>
  <CardSection title="Next steps">
    <p v-if="!job.transitions.length" class="muted">{{ ['done', 'cancelled'].includes(job.stage.category) ? 'This job is finished.' : 'No steps lead out of this stage.' }}</p>
    <div v-else class="steps">
      <div v-for="t in job.transitions" :key="t.key" class="step" :class="{ allowed: t.allowed }">
        <div class="step-head">
          <strong>{{ t.name }}</strong>
          <button v-if="runnable(t)" class="small" :class="{ primary: t.allowed }" type="button" @click="run(t)">{{ needs(t) ? `${t.name}…` : t.name }}</button>
          <span v-else class="muted small">{{ t.allowed ? 'Not available to you' : 'Blocked' }}</span>
        </div>
        <p v-if="needs(t)" class="muted small">{{ t.failures.map((f) => failureText(f, schema)).join('; ') }}</p>
        <ul v-if="!t.allowed && !needs(t)" class="why"><li v-for="(f, i) in t.failures" :key="i">{{ failureText(f, schema) }}</li></ul>
      </div>
    </div>
  </CardSection>
</template>
