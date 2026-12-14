<script setup lang="ts">
// A submitted form (or the filled-in job details), read-only. `template` may be null: then the answer's own keys show.
import { computed } from 'vue';
import { answerRows, cellText, type FormTemplate, type FormSubmission } from '../evidence';
import { cap, fmtDateTime, humanize } from '../format';

const props = defineProps<{
  template: FormTemplate | null;
  submission: Pick<FormSubmission, 'data'> & Partial<Pick<FormSubmission, 'templateKey' | 'templateVersion' | 'submittedAt' | 'stage'>>;
  /** Hide the name/version/time line (the job page puts its own heading above). */
  hideHead?: boolean;
}>();

const rows = computed(() => answerRows(props.template, (props.submission.data ?? {}) as Record<string, unknown>));
const name = computed(() => props.template?.name ?? cap(humanize(props.submission.templateKey ?? 'form')));
const meta = computed(() => [
  props.submission.templateVersion ? `version ${props.submission.templateVersion}` : null,
  props.submission.submittedAt ? `submitted ${fmtDateTime(props.submission.submittedAt)}` : null,
  props.submission.stage ? `at ${humanize(props.submission.stage)}` : null,
].filter(Boolean).join(' · '));
</script>

<template>
  <div class="ev-submission">
    <div v-if="!hideHead" class="ev-head">
      <strong>{{ name }}</strong>
      <span class="ev-meta">{{ meta }}</span>
    </div>
    <dl v-if="rows.length" class="ev-fields">
      <template v-for="r in rows" :key="r.name">
        <dt>{{ r.label }}</dt>
        <dd :class="{ 'ev-empty': !r.shown }">
          <template v-if="!r.shown">Not filled in</template>
          <template v-else-if="r.shown.kind === 'text'">{{ r.shown.text }}</template>
          <pre v-else-if="r.shown.kind === 'json'" class="ev-json">{{ r.shown.text }}</pre>
          <div v-else class="ev-table-wrap">
            <table class="ev-table">
              <thead><tr><th scope="col">#</th><th v-for="c in r.shown.columns" :key="c.name" scope="col">{{ c.label }}</th></tr></thead>
              <tbody>
                <tr v-for="(row, i) in r.shown.rows" :key="i">
                  <td>{{ i + 1 }}</td>
                  <td v-for="c in r.shown.columns" :key="c.name">{{ cellText(c.spec, row[c.name]) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </dd>
      </template>
    </dl>
    <p v-else class="muted">No answers recorded.</p>
  </div>
</template>
