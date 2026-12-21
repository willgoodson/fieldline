<script setup lang="ts">
// Photos and documents, and the forms submitted on the job: add photos and files, delete them, and submit another form.
import { computed, ref, watch } from 'vue';
import PhotoGrid from '@/shared/components/PhotoGrid.vue';
import SubmissionView from '@/shared/components/SubmissionView.vue';
import { api } from '@/shared/api';
import { askFields, confirmDialog } from '@/shared/dialogs';
import type { Attachment, EvidenceItem, FormSubmission, FormTemplate } from '@/shared/evidence';
import { fieldsFromSchema, type JsonSchema } from '@/shared/fields';
import { cap, fmtDateTime, humanize } from '@/shared/format';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';
import { UPLOAD_ACCEPT, uploadAttachment } from '@/shared/upload';
import CardSection from '../CardSection.vue';
import type { Abilities } from '../util';

const props = defineProps<{ jobId: string; jobType: string; attachments: Attachment[] | null; forms: FormSubmission[] | null; can: Abilities; closed: boolean }>();
const emit = defineEmits<{ changed: [] }>();

const busy = ref(false);
const photoInput = ref<HTMLInputElement | null>(null);
const fileInput = ref<HTMLInputElement | null>(null);
const canAdd = computed(() => props.can.recordUsage && !props.closed);

async function chosen(input: HTMLInputElement | null, kind: 'photo' | 'document') {
  const files = [...(input?.files ?? [])];
  if (!files.length) return;
  busy.value = true;
  for (const f of files) {
    try {
      await uploadAttachment(props.jobId, f, kind);
      toast(`Uploaded ${f.name}`);
    } catch (err) { toast(`${f.name}: ${describeError(err)}`, 'err'); }
  }
  if (input) input.value = '';
  busy.value = false;
  emit('changed');
}

/** Deleting hides it from the job's evidence; the office can still see that it was deleted. */
async function remove(item: EvidenceItem): Promise<boolean> {
  const isPhoto = item.kind === 'photo';
  if (!await confirmDialog({
    title: `Delete ${isPhoto ? 'this photo' : item.filename ?? 'this document'}?`,
    message: 'It no longer counts as evidence for this job. The history still shows that it was deleted.',
    okLabel: isPhoto ? 'Delete photo' : 'Delete document', danger: true,
  })) return false;
  try {
    await api.delete('/attachments/{id}', { path: { id: String(item.id) } });
    toast(isPhoto ? 'Photo deleted' : 'Document deleted');
    emit('changed');
    return true;
  } catch (err) { toast(describeError(err), 'err'); return false; }
}
const items = computed<EvidenceItem[]>(() => (props.attachments ?? []).map((a) => ({ ...a, mine: props.can.reviewUsage || props.can.recordUsage })));

// --- Submit a form ---
const available = ref<FormTemplate[] | null>(null);
const pick = ref('');
const loadTemplates = () => api.get('/form-templates', { query: { jobType: props.jobType } })
  .then((r) => { available.value = r.data.items as unknown as FormTemplate[]; })
  .catch(() => { available.value = []; });
watch(() => props.jobType, loadTemplates, { immediate: true });

async function submitForm() {
  const t = (available.value as (FormTemplate & { key: string; version: number })[] | null)?.find((x) => x.key === pick.value);
  if (!t?.schema) return;
  const data = await askFields(t.name, fieldsFromSchema(t.schema as JsonSchema, t.ui), { okLabel: 'Submit form' });
  if (!data) return;
  try {
    await api.post('/jobs/{id}/forms', {
      path: { id: props.jobId },
      body: { templateKey: t.key, templateVersion: t.version, data, capturedAt: new Date().toISOString(), clientSubmissionId: crypto.randomUUID() } as never,
    });
    toast(`${t.name} submitted`);
    pick.value = '';
  } catch (err) { toast(describeError(err), 'err'); }
  emit('changed');
}

const sorted = computed(() => [...(props.forms ?? [])].sort((a, b) => b.submittedAt.localeCompare(a.submittedAt)));
const templates = ref<Record<string, FormTemplate | null>>({});
const keyOf = (s: FormSubmission) => `${s.templateKey}@${s.templateVersion}`;
const requested = new Set<string>();

watch(sorted, (list) => {
  for (const s of list) {
    const k = keyOf(s);
    if (requested.has(k)) continue;
    requested.add(k);
    api.get('/form-templates/{key}/versions/{version}', { path: { key: s.templateKey, version: s.templateVersion } })
      .then((r) => { templates.value[k] = r.data as unknown as FormTemplate; })
      .catch(() => { templates.value[k] = null; });
  }
}, { immediate: true });
</script>

<template>
  <CardSection :title="`Photos & documents${attachments?.length ? ` (${attachments.length})` : ''}`">
    <p v-if="attachments === null" class="muted">Photos and documents could not be loaded.</p>
    <p v-else-if="!attachments.length" class="empty">No photos or documents yet.{{ canAdd ? ' Add the first one below.' : '' }}</p>
    <PhotoGrid v-else :attachments="items" :remove="canAdd ? remove : undefined" />
    <div v-if="canAdd" class="upload-row">
      <label class="button-link" :class="{ busy }">Add photos
        <input ref="photoInput" type="file" class="visually-hidden" accept="image/*" multiple aria-label="Add photos" :disabled="busy" @change="chosen(photoInput, 'photo')">
      </label>
      <label class="button-link" :class="{ busy }">Add documents
        <input ref="fileInput" type="file" class="visually-hidden" :accept="UPLOAD_ACCEPT" multiple aria-label="Add documents" :disabled="busy" @change="chosen(fileInput, 'document')">
      </label>
    </div>
  </CardSection>
  <CardSection :title="`Forms${forms?.length ? ` (${forms.length})` : ''}`">
    <div class="forms-list">
      <p v-if="forms === null" class="muted">Forms could not be loaded.</p>
      <p v-else-if="!forms.length" class="empty">No forms submitted yet.{{ canAdd && available?.length ? ' Pick one below to submit it.' : '' }}</p>
      <template v-else>
        <details v-for="(s, i) in sorted" :key="s.id" class="form-sub" :open="i < 2">
          <summary>{{ templates[keyOf(s)]?.name ?? cap(humanize(s.templateKey)) }} · {{ fmtDateTime(s.submittedAt) }}</summary>
          <SubmissionView :template="templates[keyOf(s)] ?? null" :submission="s" hide-head />
        </details>
      </template>
    </div>
    <form v-if="canAdd && forms !== null" class="inline-form" @submit.prevent="submitForm">
      <select v-model="pick" aria-label="Form to submit" required>
        <option value="" disabled>{{ available?.length ? 'Pick a form…' : 'No forms for this job type' }}</option>
        <option v-for="t in (available as (FormTemplate & { key: string })[] ?? [])" :key="t.key" :value="t.key">{{ t.name }}</option>
      </select>
      <button class="small" type="submit" :disabled="!pick">Fill in form…</button>
    </form>
  </CardSection>
</template>
