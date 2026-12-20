<script setup lang="ts">
// Import jobs from a CSV file: choose the file, say where each column goes, check every row (a dry run on the
// server), then import. Rows are keyed by external ref, so importing the same file again changes nothing.
import { computed, ref } from 'vue';
import { api, type Answer } from '@/shared/api';
import AppDialog from '@/shared/components/AppDialog.vue';
import { parseCsvText } from '@/shared/csv';
import { describeError } from '@/shared/problem';
import { jobTypes } from '@/shared/reference';
import { ADDRESS_PARTS, customKeys, TARGET_GROUPS, guessTargets, planRows, type ImportRow, type PlannedRow, type Target } from './importJobs';

const emit = defineEmits<{ close: []; imported: [] }>();

type Outcome = Answer<'/jobs/import', 'post'>;
type Result = Outcome['results'][number];
type Checked = PlannedRow & { result: Result | null };

const MAX_ROWS = 5000;
const CHUNK_ROWS = 200;
const CHUNK_BYTES = 600_000; // the API takes 1 MB per request

const step = ref<'file' | 'map' | 'check' | 'done'>('file');
const fileName = ref('');
const headers = ref<string[]>([]);
const data = ref<string[][]>([]);
const targets = ref<Target[]>([]);
const system = ref('');
const checked = ref<Checked[]>([]);
const onlyProblems = ref(false);
const done = ref<Outcome['summary'] | null>(null);
const doneFailures = ref<Checked[]>([]);
const busy = ref(false);
const progress = ref('');
const error = ref('');

const customOptions = computed(() => customKeys(jobTypes.value));
const addressOptions = computed(() => [...new Set([...ADDRESS_PARTS, ...targets.value.filter((t) => t.startsWith('address.')).map((t) => t.slice(8))])]);
const ADDRESS_LABELS: Record<string, string> = { line1: 'Address line 1', line2: 'Address line 2', city: 'City', state: 'State / region', postcode: 'Postcode / ZIP', country: 'Country' };
const addressLabel = (p: string) => ADDRESS_LABELS[p] ?? `Address: ${p}`;
const extraCustom = computed(() => targets.value.filter((t) => t.startsWith('customData.') && !customOptions.value.includes(t.slice(11))).map((t) => t.slice(11)));
const usesRefColumn = computed(() => targets.value.includes('externalRef'));
const mapped = computed(() => targets.value.includes('number') || targets.value.includes('externalId') || targets.value.includes('externalRef'));
const sample = (c: number) => data.value.find((r) => (r[c] ?? '').trim() !== '')?.[c] ?? '';

async function chooseFile(e: Event) {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (!file) return;
  error.value = '';
  const rows = parseCsvText(await file.text());
  if (rows.length < 2) { error.value = 'The file needs a header row and at least one row of jobs.'; return; }
  if (rows.length - 1 > MAX_ROWS) { error.value = `The file has ${rows.length - 1} rows; import at most ${MAX_ROWS} at a time.`; return; }
  fileName.value = file.name;
  headers.value = rows[0]!.map((h) => h.trim());
  data.value = rows.slice(1);
  targets.value = guessTargets(headers.value, jobTypes.value);
  // The external system: the one most rows of an "External refs" column use.
  const refCol = targets.value.indexOf('externalRef');
  const counts = new Map<string, number>();
  if (refCol >= 0) for (const r of data.value) for (const ref of (r[refCol] ?? '').split(/\s+/)) { const s = ref.split(':')[0]; if (s && ref.includes(':')) counts.set(s, (counts.get(s) ?? 0) + 1); }
  system.value = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '';
  step.value = 'map';
}

/** Sends rows in requests of at most 200 rows and about 600 KB. */
async function send(rows: ImportRow[], dryRun: boolean, label: string): Promise<Outcome> {
  const all: Outcome = { dryRun, summary: { created: 0, updated: 0, unchanged: 0, failed: 0 }, results: [] };
  let i = 0;
  while (i < rows.length) {
    const chunk: ImportRow[] = [];
    let bytes = 0;
    while (i < rows.length && chunk.length < CHUNK_ROWS) {
      const size = JSON.stringify(rows[i]).length;
      if (chunk.length && bytes + size > CHUNK_BYTES) break;
      chunk.push(rows[i]!);
      bytes += size;
      i++;
    }
    progress.value = `${label} ${i} of ${rows.length}…`;
    const { data: out } = await api.post('/jobs/import', { body: { dryRun, rows: chunk } });
    for (const k of ['created', 'updated', 'unchanged', 'failed'] as const) all.summary[k] += out.summary[k];
    all.results.push(...out.results.map((r) => ({ ...r, row: r.row + i - chunk.length })));
  }
  return all;
}

async function check() {
  error.value = '';
  if (!mapped.value) { error.value = 'Choose the column with the job number, the external ID or the external refs.'; return; }
  if (!system.value.trim() && targets.value.includes('externalId') && !usesRefColumn.value) { error.value = 'Name the external system the IDs come from.'; return; }
  if (system.value.trim() && !/^[a-z][a-z0-9_-]*$/.test(system.value.trim())) { error.value = 'The external system is lower case letters, digits, - or _, starting with a letter.'; return; }
  busy.value = true;
  try {
    const plan = planRows(data.value, targets.value, system.value, jobTypes.value);
    const sendable = plan.filter((p) => p.row);
    const out = await send(sendable.map((p) => p.row!), true, 'Checking rows');
    const byLine = new Map(sendable.map((p, i) => [p.line, out.results[i] ?? null]));
    checked.value = plan.map((p) => ({ ...p, result: byLine.get(p.line) ?? null }));
    onlyProblems.value = false;
    step.value = 'check';
  } catch (err) {
    error.value = `Could not check the rows: ${describeError(err)}`;
  } finally {
    busy.value = false;
    progress.value = '';
  }
}

/** What is wrong with a row: found here, or by the server (with the custom fields that do not fit, if that is it). */
function problem(c: Checked): string {
  if (c.error) return c.error;
  if (c.result?.status !== 'failed') return '';
  const e = c.result.error;
  const fields = (e?.problems ?? []).map((p) => `${String(p.path ?? '').replace(/^\//, '').replaceAll('/', '.') || 'value'} ${String(p.message ?? '')}`.trim());
  return fields.length ? `Job details: ${fields.join('; ')}.` : e?.title ?? 'Refused.';
}
const willChange = computed(() => checked.value.filter((c) => c.result && (c.result.status === 'created' || c.result.status === 'updated')));
const counts = computed(() => {
  const n = (s: string) => checked.value.filter((c) => c.result?.status === s).length;
  return { created: n('created'), updated: n('updated'), unchanged: n('unchanged'), problems: checked.value.filter((c) => problem(c)).length };
});
const shown = computed(() => (onlyProblems.value ? checked.value.filter((c) => problem(c)) : checked.value).slice(0, 500));
const RESULT: Record<string, string> = { created: 'New job', updated: 'Update', unchanged: 'No change' };
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

async function runImport() {
  error.value = '';
  busy.value = true;
  try {
    const rows = willChange.value;
    const out = await send(rows.map((c) => c.row!), false, 'Importing');
    done.value = out.summary;
    doneFailures.value = rows.map((c, i) => ({ ...c, result: out.results[i] ?? null })).filter((c) => c.result?.status === 'failed');
    step.value = 'done';
    emit('imported');
  } catch (err) {
    error.value = `The import stopped: ${describeError(err)}. Rows sent before this were imported; check the file again to see where it got to.`;
  } finally {
    busy.value = false;
    progress.value = '';
  }
}
</script>

<template>
  <AppDialog id="import-jobs-dialog" class="wide" open title="Import jobs from CSV" @close="emit('close')">
    <form v-if="step === 'file'" @submit.prevent>
      <p class="muted small">
        Each row is one job, matched by its job number or its external ID (the job's ID in the system the file comes from).
        A new external ID creates a job; a known one, or a job number, updates that job. Importing the same file again changes
        nothing. A file from Export CSV imports as it is.
      </p>
      <label>CSV file <input id="import-file" type="file" accept=".csv,text/csv,text/plain" @change="chooseFile"></label>
      <p id="import-error" class="error" role="alert">{{ error }}</p>
      <menu><button type="button" @click="emit('close')">Cancel</button></menu>
    </form>

    <form v-else-if="step === 'map'" @submit.prevent="check">
      <p class="muted small">{{ fileName }}: {{ plural(data.length, 'row') }}. Choose where each column goes. Empty cells leave a job's value as it is.</p>
      <label>External system
        <input id="import-system" v-model.trim="system" name="system" maxlength="64" placeholder="e.g. crm" autocomplete="off">
      </label>
      <p class="muted small hint">{{ usesRefColumn ? 'Picks this system\'s ref from the External refs column. Leave it empty to use each row\'s first ref.' : 'A short lower-case name for where the IDs come from, such as crm or billing.' }}</p>
      <div class="import-scroll">
        <table id="import-columns" class="grid">
          <thead><tr><th scope="col">Column</th><th scope="col">Example</th><th scope="col">Goes to</th></tr></thead>
          <tbody>
            <tr v-for="(h, c) in headers" :key="c">
              <td>{{ h || `Column ${c + 1}` }}</td>
              <td class="muted example">{{ sample(c) }}</td>
              <td>
                <select v-model="targets[c]" :aria-label="`Where ${h || `column ${c + 1}`} goes`">
                  <option value="">Leave out</option>
                  <optgroup v-for="g in TARGET_GROUPS.slice(0, 1)" :key="g.label" :label="g.label">
                    <option v-for="o in g.options" :key="o.value" :value="o.value">{{ o.label }}</option>
                  </optgroup>
                  <optgroup label="Address"><option v-for="p in addressOptions" :key="p" :value="`address.${p}`">{{ addressLabel(p) }}</option></optgroup>
                  <optgroup v-for="g in TARGET_GROUPS.slice(1)" :key="g.label" :label="g.label">
                    <option v-for="o in g.options" :key="o.value" :value="o.value">{{ o.label }}</option>
                  </optgroup>
                  <optgroup v-if="customOptions.length || extraCustom.length" label="Custom data">
                    <option v-for="k in [...customOptions, ...extraCustom]" :key="k" :value="`customData.${k}`">Custom: {{ k }}</option>
                  </optgroup>
                </select>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <p id="import-error" class="error" role="alert">{{ error }}</p>
      <p class="muted small progress" role="status" aria-live="polite">{{ progress }}</p>
      <menu>
        <button type="button" @click="step = 'file'">Back</button>
        <button type="button" @click="emit('close')">Cancel</button>
        <button id="import-check" type="submit" class="primary" :disabled="busy">{{ busy ? 'Checking…' : 'Check rows' }}</button>
      </menu>
    </form>

    <form v-else-if="step === 'check'" @submit.prevent="runImport">
      <p id="import-summary" class="small">
        {{ counts.created }} new, {{ counts.updated }} to update, {{ counts.unchanged }} unchanged<template v-if="counts.problems">, <strong>{{ plural(counts.problems, 'row') }} with problems</strong> (left out)</template>.
        Nothing has changed yet.
      </p>
      <label v-if="counts.problems" class="inline small"><input v-model="onlyProblems" type="checkbox"> Show only rows with problems</label>
      <div class="import-scroll">
        <table id="import-rows" class="grid">
          <thead><tr><th scope="col" class="num">Row</th><th scope="col">External ref</th><th scope="col">Title</th><th scope="col">Result</th></tr></thead>
          <tbody>
            <tr v-for="c in shown" :key="c.line">
              <td class="num">{{ c.line }}</td>
              <td class="code">{{ c.ref || '—' }}</td>
              <td>{{ c.title || (c.result?.number ?? '') }}</td>
              <td>
                <span v-if="problem(c)" class="pill off">Problem</span>
                <span v-else class="pill" :class="{ ok: c.result?.status === 'created' }">{{ RESULT[c.result?.status ?? ''] ?? '' }}</span>
                <div v-if="problem(c)" class="small">{{ problem(c) }}</div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-if="(onlyProblems ? counts.problems : checked.length) > shown.length" class="muted small">Showing the first {{ shown.length }} rows.</p>
      <p id="import-error" class="error" role="alert">{{ error }}</p>
      <p class="muted small progress" role="status" aria-live="polite">{{ progress }}</p>
      <menu>
        <button type="button" :disabled="busy" @click="step = 'map'">Back</button>
        <button type="button" @click="emit('close')">Cancel</button>
        <button id="import-run" type="submit" class="primary" :disabled="busy || !willChange.length">
          {{ busy ? 'Importing…' : willChange.length ? `Import ${plural(willChange.length, 'job')}` : 'Nothing to import' }}
        </button>
      </menu>
    </form>

    <form v-else @submit.prevent="emit('close')">
      <p id="import-done" role="status">
        Imported: {{ done?.created ?? 0 }} new, {{ done?.updated ?? 0 }} updated<template v-if="done?.failed">, {{ done.failed }} refused</template>.
      </p>
      <ul v-if="doneFailures.length" class="small">
        <li v-for="c in doneFailures" :key="c.line">Row {{ c.line }} ({{ c.ref }}): {{ problem(c) }}</li>
      </ul>
      <menu><button type="submit" class="primary">Close</button></menu>
    </form>
  </AppDialog>
</template>

<style scoped>
.import-scroll { overflow: auto; max-height: min(50vh, 420px); border: 1px solid var(--line); border-radius: var(--radius); }
.import-scroll table.grid { min-width: 480px; width: 100%; }
.import-scroll thead th { position: sticky; top: 0; z-index: 1; background: var(--panel-raised); box-shadow: 0 1px 0 var(--line); }
#import-rows td.code { white-space: nowrap; overflow-wrap: normal; }
#import-rows td:nth-child(3) { overflow-wrap: anywhere; min-width: 8em; }
.import-scroll select { width: 100%; min-width: 160px; }
.example { max-width: 220px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; overflow-wrap: anywhere; }
.hint { margin-top: -8px; }
.progress:empty { display: none; }
</style>
