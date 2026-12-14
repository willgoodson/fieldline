<script setup lang="ts">
// Submitted forms (tap to read; correct from there), drafts kept on this phone, and every form to fill.
import { fmtDateTime, humanize } from '@/shared/format';
import { fillForm, openSubmission } from './actions';
import { draftsFor } from './drafts';
import type { FormSubmission, FullJob, Template } from './types';

const props = defineProps<{ job: FullJob; forms: FormSubmission[]; templates: Template[] }>();
const tplOf = (key: string) => props.templates.find((t) => t.key === key) ?? null;
const name = (key: string) => tplOf(key)?.name ?? humanize(key);
const hasDraft = (key: string) => draftsFor(props.job.id).some((d) => d.templateKey === key);
</script>

<template>
  <section class="card-block">
    <header><h3>Forms</h3></header>
    <ul v-if="forms.length" class="form-list">
      <li v-for="f in [...forms].reverse()" :key="f.id">
        <button type="button" class="form-item" @click="openSubmission(job, f, tplOf(f.templateKey))">
          <span>📝 {{ name(f.templateKey) }}</span>
          <span class="muted small">Submitted {{ fmtDateTime(f.submittedAt) }} · tap to read</span>
        </button>
      </li>
    </ul>
    <p v-else class="muted">No forms submitted yet.</p>
    <div class="upload-row">
      <button v-for="t in templates" :key="t.key" type="button" class="big" @click="fillForm(job, t)">
        {{ hasDraft(t.key) ? `Continue “${t.name}” (draft)` : `Fill “${t.name}”` }}
      </button>
    </div>
  </section>
</template>
