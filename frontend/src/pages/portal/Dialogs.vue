<script setup lang="ts">
// The field app's own dialogs: Keep this draft?, a submitted form read-only, and Record time & materials.
import { computed, ref, watch } from 'vue';
import AppDialog from '@/shared/components/AppDialog.vue';
import SubmissionView from '@/shared/components/SubmissionView.vue';
import type { FormTemplate } from '@/shared/evidence';
import { fmtDateTime, humanize } from '@/shared/format';
import { describeError } from '@/shared/problem';
import { draftPrompt } from './drafts';
import { saveUsage, usageEdit, viewState } from './actions';
import { state } from './store';
import { today } from './util';

// --- Keep this draft? ---
function choose(choice: 'keep' | 'discard' | 'edit') {
  const resolve = draftPrompt.resolve;
  draftPrompt.resolve = null;
  draftPrompt.open = false;
  resolve?.(choice);
}

// --- A submitted form, read-only ---
function closeView(result: 'close' | 'correct') {
  const resolve = viewState.resolve;
  viewState.resolve = null;
  viewState.open = false;
  resolve?.(result);
}
const viewTitle = computed(() => viewState.template?.name ?? humanize(viewState.submission?.templateKey));
const viewMeta = computed(() => {
  const s = viewState.submission;
  return s ? `Version ${s.templateVersion} · submitted ${fmtDateTime(s.submittedAt)}${s.stage ? ` · during ${humanize(s.stage)}` : ''}` : '';
});

// --- Time & materials ---
const f = ref({ code: '', quantity: '', unit: '', workDate: '', crewId: '', worker: '', notes: '' });
const error = ref('');
const saving = ref(false);
const entry = computed(() => usageEdit.entry);
const title = computed(() => (entry.value ? (entry.value.status === 'rejected' ? 'Fix and resubmit' : 'Edit entry') : 'Record time & materials'));
const jobLine = computed(() => (usageEdit.job ? `${usageEdit.job.number} · ${usageEdit.job.title}${entry.value?.reviewNote ? ` · Reviewer: ${entry.value.reviewNote}` : ''}` : ''));
const groups = computed(() => {
  const by = new Map<string, typeof state.codes>();
  for (const c of state.codes) by.set(c.kind, [...(by.get(c.kind) ?? []), c]);
  return [...by.entries()];
});
const crewChoices = computed(() => (state.myCrews.length ? state.myCrews : state.crews));
const unitOf = (code: string) => state.codes.find((c) => c.code === code)?.unit ?? '';

watch(() => usageEdit.open, (open) => {
  if (!open) return;
  const e = usageEdit.entry;
  error.value = '';
  const code = e?.code ?? state.codes[0]?.code ?? '';
  f.value = {
    code, quantity: e ? String(e.quantity) : '', unit: unitOf(code), workDate: e?.workDate ?? today(),
    crewId: e?.crewId ?? (!e && crewChoices.value.length === 1 ? crewChoices.value[0]!.id : ''), worker: e?.worker ?? '', notes: e?.notes ?? '',
  };
});

async function submit() {
  if (!usageEdit.job) return;
  saving.value = true;
  const v = f.value;
  try {
    await saveUsage(usageEdit.job, usageEdit.entry, {
      code: v.code, quantity: Number(v.quantity), workDate: v.workDate, crewId: v.crewId || null, worker: v.worker.trim() || null, notes: v.notes.trim() || null,
    });
    usageEdit.open = false;
  } catch (err) {
    error.value = describeError(err);
  } finally { saving.value = false; }
}
</script>

<template>
  <AppDialog id="draft-dialog" :open="draftPrompt.open" title="Keep this draft?" @close="choose('edit')">
    <p class="muted">Your answers are saved on this phone. Keep them to finish later, or discard them.</p>
    <menu class="stack">
      <button type="button" @click="choose('edit')">Keep editing</button>
      <button type="button" class="danger" @click="choose('discard')">Discard draft</button>
      <button type="button" class="primary" @click="choose('keep')">Keep draft</button>
    </menu>
  </AppDialog>

  <AppDialog id="view-dialog" :open="viewState.open" :title="viewTitle" @close="closeView('close')">
    <p id="view-meta" class="muted small">{{ viewMeta }}</p>
    <div id="view-body" class="view-body">
      <SubmissionView v-if="viewState.submission" :template="(viewState.template as FormTemplate | null)" :submission="viewState.submission" hide-head />
    </div>
    <menu>
      <button type="button" @click="closeView('close')">Close</button>
      <button v-if="viewState.canCorrect && viewState.template" id="view-correct" type="button" class="primary" @click="closeView('correct')">Submit correction</button>
    </menu>
  </AppDialog>

  <AppDialog id="usage-dialog" :open="usageEdit.open" :title="title" @close="usageEdit.open = false">
    <form id="usage-form" @submit.prevent="submit">
      <p id="usage-job" class="muted">{{ jobLine }}</p>
      <label>Code
        <select v-model="f.code" name="code" required @change="f.unit = unitOf(f.code)">
          <optgroup v-for="[kind, codes] in groups" :key="kind" :label="humanize(kind)">
            <option v-for="c in codes" :key="c.code" :value="c.code">{{ c.code }} – {{ c.name }}</option>
          </optgroup>
        </select>
      </label>
      <div class="form-row">
        <label>Quantity <input v-model="f.quantity" name="quantity" type="number" min="0.001" step="any" required></label>
        <label>Unit <input :value="f.unit" name="unit" disabled></label>
        <label>Work date <input v-model="f.workDate" name="workDate" type="date" :max="today()" required></label>
      </div>
      <div class="form-row">
        <label>Crew
          <select v-model="f.crewId" name="crewId"><option value="">—</option><option v-for="c in crewChoices" :key="c.id" :value="c.id">{{ c.name }}</option></select>
        </label>
        <label>Worker <input v-model="f.worker" name="worker" placeholder="optional"></label>
      </div>
      <label>Notes <textarea v-model="f.notes" name="notes" rows="2" /></label>
      <p id="usage-error" class="error" role="alert">{{ error }}</p>
      <menu>
        <button type="button" @click="usageEdit.open = false">Cancel</button>
        <button type="submit" class="primary" :disabled="saving">Save changes</button>
      </menu>
    </form>
  </AppDialog>
</template>
