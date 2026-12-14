<script setup lang="ts">
// Next steps: the workflow transitions out of the job's stage. A step that only waits for fields asks for them in a dialog.
import { api, ifMatch } from '@/shared/api';
import { askFields } from '@/shared/dialogs';
import { failureText, fieldsStepNeeds, stepFieldSpecs, type JsonSchema } from '@/shared/fields';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';
import type { FullJob } from './util';

type Step = NonNullable<FullJob['transitions']>[number];
const props = defineProps<{ job: FullJob; schema: JsonSchema | null }>();
const emit = defineEmits<{ changed: [] }>();

async function run(t: Step) {
  let input: Record<string, unknown> | undefined;
  const needs = fieldsStepNeeds(t);
  if (needs?.length) {
    const values = await askFields(t.name, stepFieldSpecs(needs, props.schema), { initial: props.job.customData, intro: 'These are saved on the job as part of this step.', okLabel: t.name });
    if (!values) return;
    input = values;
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
</script>

<template>
  <div class="section">
    <h3>Next steps</h3>
    <div v-if="job.transitions?.length" style="display: grid; gap: 6px">
      <div v-for="t in job.transitions" :key="t.key" class="transition" :class="{ allowed: t.allowed }">
        <div style="display: flex; justify-content: space-between; align-items: center; gap: 8px">
          <strong>{{ t.name }}</strong>
          <button v-if="t.allowed || fieldsStepNeeds(t)" class="small primary" type="button" @click="run(t)">{{ fieldsStepNeeds(t) ? `${t.name}…` : t.name }}</button>
          <span v-else class="muted">Blocked</span>
        </div>
        <p v-if="fieldsStepNeeds(t)" class="muted small">{{ t.failures.map((f) => failureText(f, schema)).join('; ') }}</p>
        <ul v-if="!t.allowed && !fieldsStepNeeds(t)" class="why"><li v-for="(f, i) in t.failures" :key="i">{{ failureText(f, schema) }}</li></ul>
      </div>
    </div>
    <p v-else class="muted">This job is finished.</p>
  </div>
</template>
