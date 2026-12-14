<script setup lang="ts">
// Photos and files, and the forms submitted on the job.
import { computed, ref, watch } from 'vue';
import PhotoGrid from '@/shared/components/PhotoGrid.vue';
import SubmissionView from '@/shared/components/SubmissionView.vue';
import { api } from '@/shared/api';
import type { Attachment, FormSubmission, FormTemplate } from '@/shared/evidence';
import { cap, fmtDateTime, humanize } from '@/shared/format';
import CardSection from '../CardSection.vue';

const props = defineProps<{ attachments: Attachment[] | null; forms: FormSubmission[] | null }>();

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
  <CardSection title="Evidence">
    <h4>Photos and files{{ attachments?.length ? ` (${attachments.length})` : '' }}</h4>
    <p v-if="attachments === null" class="muted">Photos and files could not be loaded.</p>
    <p v-else-if="!attachments.length" class="muted">No photos or files yet.</p>
    <PhotoGrid v-else :attachments="attachments" />
    <h4>Forms{{ forms?.length ? ` (${forms.length})` : '' }}</h4>
    <div class="forms-list">
      <p v-if="forms === null" class="muted">Forms could not be loaded.</p>
      <p v-else-if="!forms.length" class="muted">No forms submitted.</p>
      <template v-else>
        <details v-for="(s, i) in sorted" :key="s.id" class="form-sub" :open="i < 2">
          <summary>{{ templates[keyOf(s)]?.name ?? cap(humanize(s.templateKey)) }} · {{ fmtDateTime(s.submittedAt) }}</summary>
          <SubmissionView :template="templates[keyOf(s)] ?? null" :submission="s" hide-head />
        </details>
      </template>
    </div>
  </CardSection>
</template>
