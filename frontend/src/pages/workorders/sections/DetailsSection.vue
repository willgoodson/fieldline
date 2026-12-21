<script setup lang="ts">
// Job details: the job type's custom fields, only those filled in; "Edit details" shows every field.
import { computed } from 'vue';
import { api, ifMatch } from '@/shared/api';
import { askFields } from '@/shared/dialogs';
import SubmissionView from '@/shared/components/SubmissionView.vue';
import { fieldsFromSchema, type JsonSchema } from '@/shared/fields';
import { describeError } from '@/shared/problem';
import type { JobType } from '@/shared/reference';
import { toast } from '@/shared/toast';
import CardSection from '../CardSection.vue';
import { type Abilities, type FullJob } from '../util';

const props = defineProps<{ job: FullJob; jt: JobType | null; can: Abilities }>();
const emit = defineEmits<{ changed: [] }>();

const schema = computed(() => (props.jt?.customFieldSchema ?? null) as JsonSchema | null);
const specs = computed(() => (schema.value ? fieldsFromSchema(schema.value) : []));
const has = (v: unknown) => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && !v.length);
const data = computed(() => props.job.customData as Record<string, unknown>);
const filled = computed(() => Object.fromEntries(Object.entries(data.value).filter(([, v]) => has(v))));
const template = computed(() => {
  const s = schema.value;
  if (!s) return null;
  return { name: '', schema: { ...s, properties: Object.fromEntries(Object.entries(s.properties ?? {}).filter(([k]) => has(data.value[k]))) } };
});
const nothing = computed(() => !specs.value.length && !Object.keys(data.value).length);

async function edit() {
  const job = props.job;
  const values = await askFields(`${job.number}: details`, specs.value.map((f) => ({ ...f, required: false })), { initial: data.value, okLabel: 'Save details' });
  if (!values) return;
  const patch: Record<string, unknown> = { ...values };
  for (const f of specs.value) if (!(f.name in values) && data.value[f.name] !== undefined) patch[f.name] = null;
  try {
    await api.patch('/jobs/{id}', { path: { id: job.id }, body: { customData: patch }, headers: ifMatch(job.version) });
    toast(`${job.number}: details saved`);
  } catch (err) {
    toast((err as { status?: number }).status === 412 ? 'Someone changed this job while you had it open. Showing the latest; please try again.' : describeError(err), 'err');
  }
  emit('changed');
}
</script>

<template>
  <CardSection title="Job details">
    <template v-if="can.editDetails && specs.length" #actions><button type="button" class="link-button small" @click="edit">Edit details</button></template>
    <p v-if="nothing" class="muted">This job type has no extra fields.</p>
    <template v-else>
      <SubmissionView v-if="Object.keys(filled).length" class="details-view" :template="template" :submission="{ data: filled }" hide-head />
      <p v-else class="muted">Nothing filled in yet. Steps ask for these when they need them.</p>
    </template>
  </CardSection>
</template>
