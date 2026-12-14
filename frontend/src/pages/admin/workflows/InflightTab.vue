<script setup lang="ts">
// In-flight jobs: how many open jobs run on each version, and a form to move them to another version.
import { computed, reactive, ref, watch } from 'vue';
import { api, type Answer } from '@/shared/api';
import { confirmDialog } from '@/shared/dialogs';
import { humanize } from '@/shared/format';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';
import type { Definition, VersionRef } from './types';

type Jobs = Answer<'/workflows/{key}/jobs', 'get'>['items'];
type Migration = Answer<'/workflows/{key}/migrations', 'post'>;

const props = defineProps<{ workflowKey: string; versions: VersionRef[]; stamp: number; getDefinition: (version: number) => Promise<Definition> }>();

const items = ref<Jobs>([]);
const form = reactive({ from: 0, to: 0 });
const stageMap = reactive<Record<string, string>>({});
const fromStages = ref<string[]>([]);
const targetStages = ref<{ key: string; name: string }[]>([]);
const toStageKeys = ref<string[]>([]);
const dryRun = ref<Migration | null>(null);
const result = ref<{ ok: boolean; text: string; data?: Migration } | null>(null);
const bad = ref('');

const published = computed(() => props.versions.filter((v) => v.status === 'published').map((v) => Number(v.version)));
const latest = computed(() => published.value.at(-1));
const older = computed(() => items.value.filter((v) => Number(v.version) !== latest.value));
const showForm = computed(() => older.value.length > 0 && published.value.length >= 2);

async function load() {
  try {
    items.value = (await api.get('/workflows/{key}/jobs', { path: { key: props.workflowKey } })).data.items;
  } catch (err) { toast(describeError(err), 'err'); return; }
  if (!showForm.value) return;
  form.from = Number(older.value[0]?.version);
  form.to = [...published.value].reverse()[0] as number;
  await renderStageMap();
}
watch(() => [props.workflowKey, props.stamp], load, { immediate: true });

async function renderStageMap() {
  dryRun.value = null;
  result.value = null;
  for (const k of Object.keys(stageMap)) delete stageMap[k];
  const toDef = await props.getDefinition(form.to);
  fromStages.value = Object.keys(items.value.find((v) => Number(v.version) === form.from)?.stages ?? {});
  toStageKeys.value = toDef.stages.map((s) => s.key);
  targetStages.value = toDef.stages.filter((s) => s.category === 'open' || s.category === 'active');
}

async function run(dry: boolean) {
  const map: Record<string, string> = {};
  for (const [k, v] of Object.entries(stageMap)) if (v) map[k] = v;
  const body = { fromVersion: form.from, toVersion: form.to, stageMap: map, dryRun: dry };
  if (!dry && !await confirmDialog({ title: `Move ${dryRun.value?.summary.jobs ?? 'these'} job(s) from v${body.fromVersion} to v${body.toVersion}?`, okLabel: 'Migrate jobs' })) return;
  try {
    const { data } = await api.post('/workflows/{key}/migrations', { path: { key: props.workflowKey }, body });
    dryRun.value = dry ? data : null;
    const ok = data.summary.failed === 0;
    result.value = {
      ok, data,
      text: data.applied ? `Moved ${data.summary.jobs} job(s) to v${data.toVersion}.`
        : ok ? `${data.summary.jobs} job(s) can move. Nothing has changed yet.` : `${data.summary.failed} job(s) have no matching stage. Map their stages, then dry-run again.`,
    };
    bad.value = '';
    if (data.applied) {
      toast(`Migrated ${data.summary.jobs} job(s)`);
      await load();
      result.value = { ok, data, text: `Moved ${data.summary.jobs} job(s) to v${data.toVersion}.` };
    }
  } catch (err) {
    result.value = { ok: false, text: describeError(err) };
  }
}

const canApply = computed(() => !!dryRun.value && dryRun.value.summary.failed === 0 && dryRun.value.summary.jobs > 0);
</script>

<template>
  <div>
    <table class="grid">
      <thead><tr><th>Version</th><th>Open / active jobs</th><th>By stage</th></tr></thead>
      <tbody id="jobs-by-version">
        <tr v-for="v in items" :key="v.version">
          <td>v{{ v.version }}{{ Number(v.version) === latest ? ' (latest)' : '' }}</td>
          <td>{{ v.openJobs }}</td>
          <td>{{ Object.entries(v.stages).map(([s, n]) => `${humanize(s)}: ${n}`).join(' · ') }}</td>
        </tr>
        <tr v-if="!items.length"><td colspan="3" class="muted">No open or active jobs use this workflow.</td></tr>
      </tbody>
    </table>
    <form v-if="showForm" id="migrate-form" class="migrate" @submit.prevent>
      <h3>Move in-flight jobs to another version</h3>
      <p class="muted small">Jobs keep their stage key when the new version has it. Map the stages it does not have. No guards or actions run, and every move is recorded in the job's history.</p>
      <div class="row">
        <label>From version <select v-model.number="form.from" name="from" @change="renderStageMap"><option v-for="v in older" :key="v.version" :value="Number(v.version)">v{{ v.version }} ({{ v.openJobs }} jobs)</option></select></label>
        <label>To version <select v-model.number="form.to" name="to" @change="renderStageMap"><option v-for="v in [...published].reverse()" :key="v" :value="v">v{{ v }}</option></select></label>
      </div>
      <div id="stage-map" class="stage-map">
        <div class="muted small">Stages with jobs on v{{ form.from }}, and where they go in v{{ form.to }}:</div>
        <div v-for="s in fromStages" :key="s" class="map-row">
          <span>{{ humanize(s) }}</span><span class="muted">→</span>
          <select v-model="stageMap[s]" :name="`map:${s}`" @change="dryRun = null; result = null">
            <option value="">{{ toStageKeys.includes(s) ? `${humanize(s)} (same key)` : '— choose a stage —' }}</option>
            <option v-for="t in targetStages.filter((x) => x.key !== s)" :key="t.key" :value="t.key">{{ t.name }}</option>
          </select>
        </div>
      </div>
      <menu class="actions">
        <button type="button" @click="run(true)">Preview migration</button>
        <button id="apply-migration" type="button" class="primary" :disabled="!canApply" @click="run(false)">Migrate jobs…</button>
      </menu>
      <div id="migration-result">
        <template v-if="result">
          <p :class="result.ok ? 'result-ok' : 'result-bad'">{{ result.text }}</p>
          <table v-if="result.data" class="grid">
            <thead><tr><th>Job</th><th>From</th><th>To</th><th /></tr></thead>
            <tbody>
              <tr v-for="i in result.data.items.slice(0, 200)" :key="i.number">
                <td>{{ i.number }}</td><td>{{ humanize(i.fromStage) }}</td><td>{{ i.toStage ? humanize(i.toStage) : '—' }}</td>
                <td :class="i.ok ? 'result-ok' : 'result-bad'">{{ i.ok ? '✓' : i.error }}</td>
              </tr>
            </tbody>
          </table>
        </template>
      </div>
    </form>
  </div>
</template>
