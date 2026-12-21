<script setup lang="ts">
// The Workflows page: the list on the left; on the right the selected workflow with Overview, Edit draft, In-flight jobs and
// Job types. Holds the draft (text and name) so switching tabs or pages never loses unsaved edits.
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { api } from '@/shared/api';
import MoreMenu from '@/shared/components/MoreMenu.vue';
import TabBar, { type TabItem } from '@/shared/components/TabBar.vue';
import { confirmDialog } from '@/shared/dialogs';
import { fmtDateTime } from '@/shared/format';
import { describeError } from '@/shared/problem';
import type { JobType } from '@/shared/reference';
import { toast } from '@/shared/toast';
import { diffDefinitions, type DefDiff } from './diff';
import DraftEditor from './DraftEditor.vue';
import InflightTab from './InflightTab.vue';
import JobTypeDialog from './JobTypeDialog.vue';
import JobTypesTab from './JobTypesTab.vue';
import { lifecycle } from './lifecycle';
import NewWorkflowDialog from './NewWorkflowDialog.vue';
import OverviewTab from './OverviewTab.vue';
import PublishDialog from './PublishDialog.vue';
import { asBody, type Definition, type DefRow, type Lookups, type WorkflowRow } from './types';

const props = defineProps<{ workflows: WorkflowRow[]; jobTypes: JobType[]; lookups: Lookups; active: boolean; reload: () => Promise<void> }>();
const emit = defineEmits<{ dirty: [on: boolean] }>();

const key = ref<string | null>(null);
const selected = ref<'draft' | number | null>(null);
const tab = ref('overview');
const defs = new Map<'draft' | number, DefRow>();
const row = ref<DefRow | null>(null);
const text = ref('');
const name = ref('');
const savedText = ref('');
const savedName = ref('');
const loadStamp = ref(0);
const inflightStamp = ref(0);
const newOpen = ref(false);
const jtDialog = ref<{ jobType: JobType | null } | null>(null);
const publishing = ref<{ diff: DefDiff | null; latest: number | undefined } | null>(null);

const wf = computed(() => props.workflows.find((w) => w.key === key.value) ?? null);
const stage = computed(() => (wf.value ? lifecycle(wf.value) : 'published'));
const versions = computed(() => wf.value?.versions ?? []);
const published = computed(() => versions.value.filter((v) => v.status !== 'draft'));
const hasDraft = computed(() => versions.value.some((v) => v.status === 'draft'));
const publishedNums = computed(() => versions.value.filter((v) => v.status === 'published').map((v) => Number(v.version)));
const latest = computed(() => publishedNums.value.at(-1));
const mineTypes = computed(() => props.jobTypes.filter((t) => t.workflowKey === key.value));
const lookups = computed<Lookups>(() => ({ ...props.lookups, jobTypes: props.jobTypes, workflowKey: key.value }));
const dirty = computed(() => !!key.value && hasDraft.value && (text.value !== savedText.value || name.value !== savedName.value));
watch(dirty, (d) => emit('dirty', d), { immediate: true });

const tabs = computed<TabItem[]>(() => [
  { key: 'overview', label: 'Overview' }, { key: 'edit', label: 'Edit draft' }, { key: 'jobs', label: 'In-flight jobs' },
  { key: 'types', label: 'Job types', count: mineTypes.value.length ? `(${mineTypes.value.length})` : '' },
]);

/** Job types that use a workflow, shown only where they add something the workflow name doesn't already say. */
function jobTypesNote(w: WorkflowRow): string {
  const names = props.jobTypes.filter((jt) => jt.workflowKey === w.key).map((jt) => jt.name);
  if (!names.length) return 'No job type uses this';
  const norm = (x: string) => x.toLowerCase().replace(/[^a-z0-9]/g, '');
  return names.length === 1 && norm(names[0] as string).startsWith(norm(w.name)) ? '' : `Used for ${names.join(', ')}`;
}
function listStatus(w: WorkflowRow): string {
  const pub = w.versions.filter((v) => v.status === 'published');
  if (lifecycle(w) === 'retired') return 'retired';
  return `${pub.length ? `v${pub.at(-1)?.version}` : 'not published yet'}${w.versions.some((v) => v.status === 'draft') ? ' · draft' : ''}`;
}

async function getVersion(v: 'draft' | number): Promise<DefRow> {
  const hit = defs.get(v);
  if (hit) return hit;
  const k = key.value as string;
  const data = v === 'draft'
    ? (await api.get('/workflows/{key}/draft', { path: { key: k } })).data
    : (await api.get('/workflows/{key}/versions/{version}', { path: { key: k, version: v } })).data;
  const r = data as unknown as DefRow;
  defs.set(v, r);
  return r;
}

/** What the Edit draft tab shows: the draft when there is one, else the selected version (read-only). */
async function loadEditor() {
  const shown = hasDraft.value ? await getVersion('draft') : await getVersion(selected.value as number | 'draft');
  name.value = savedName.value = shown.name;
  text.value = savedText.value = JSON.stringify(shown.definition, null, 2);
  loadStamp.value += 1;
}

async function select(k: string, prefer?: 'draft' | number) {
  const w = props.workflows.find((x) => x.key === k);
  if (!w) return;
  key.value = k;
  defs.clear();
  const pub = w.versions.filter((v) => v.status !== 'draft');
  const draft = w.versions.some((v) => v.status === 'draft');
  // The draft lives in the Edit draft tab; the Version list only offers it when nothing is published yet.
  if (prefer === 'draft' && pub.length) prefer = undefined;
  selected.value = prefer ?? (pub.at(-1) ? Number(pub.at(-1)?.version) : draft ? 'draft' : null);
  if (selected.value === null) { row.value = null; return; }
  row.value = await getVersion(selected.value);
  await loadEditor();
  inflightStamp.value += 1;
}

async function confirmLeave(): Promise<boolean> {
  return !dirty.value || confirmDialog({ title: 'Discard unsaved changes?', message: 'You have unsaved changes to the draft. Leaving now loses them.', okLabel: 'Discard changes', cancelLabel: 'Keep editing', danger: true });
}

async function open(k: string) {
  if (k === key.value || !await confirmLeave()) return;
  await select(k);
}

/** Re-read the lists, then show `k` again (or the empty state when it is gone). */
async function afterChange(k: string | null, prefer?: 'draft' | number) {
  await props.reload();
  await nextTick();
  if (k && props.workflows.some((w) => w.key === k)) await select(k, prefer);
  else { key.value = null; row.value = null; savedText.value = text.value; }
}

async function onVersion(e: Event) {
  const sel = e.target as HTMLSelectElement;
  if (!await confirmLeave()) { sel.value = String(selected.value); return; }
  selected.value = sel.value === 'draft' ? 'draft' : Number(sel.value);
  row.value = await getVersion(selected.value);
  await loadEditor();
}

// ---- Workflow lifecycle ----

async function newCreated(k: string, n: string) {
  newOpen.value = false;
  toast(`Created a draft of ${n}. Publish it to use it.`);
  await afterChange(k, 'draft');
  tab.value = 'edit';
}
async function openNew() { if (await confirmLeave()) newOpen.value = true; }

async function retire() {
  const w = wf.value as WorkflowRow;
  const types = props.jobTypes.filter((t) => t.workflowKey === w.key && t.active).map((t) => t.name);
  const message = `No new jobs can start on it. Jobs already running carry on to the end.${types.length ? `\n\nThese job types will be switched off: ${types.join(', ')}.` : ''}\n\nYou can restore it later.`;
  if (!await confirmDialog({ title: `Retire ${w.name}?`, message, okLabel: 'Retire workflow', danger: true })) return;
  try {
    const { data } = await api.post('/workflows/{key}/retire', { path: { key: w.key } });
    toast(`${w.name} retired${data.openJobs ? `; ${data.openJobs} running job(s) carry on` : ''}`);
    await afterChange(w.key);
  } catch (err) { toast(describeError(err), 'err'); }
}

async function restore() {
  const w = wf.value as WorkflowRow;
  try {
    await api.post('/workflows/{key}/restore', { path: { key: w.key } });
    const off = props.jobTypes.filter((t) => t.workflowKey === w.key && !t.active).length;
    toast(`${w.name} restored.${off ? ' Its job types are still switched off: turn them on in the Job types tab.' : ''}`, off ? 'warn' : undefined);
    await afterChange(w.key);
    if (off) tab.value = 'types';
  } catch (err) { toast(describeError(err), 'err'); }
}

async function remove() {
  const w = wf.value as WorkflowRow;
  if (!await confirmDialog({ title: `Delete ${w.name}?`, message: 'This deletes all its versions and can’t be undone.', okLabel: 'Delete workflow', danger: true })) return;
  try {
    await api.delete('/workflows/{key}', { path: { key: w.key } });
    toast(`${w.name} deleted`);
    savedText.value = text.value; // nothing left to lose
    await afterChange(null);
  } catch (err) { toast(describeError(err), 'err'); }
}

// ---- Draft ----

async function startDraft() {
  const base = await getVersion(selected.value as number | 'draft');
  try {
    await api.put('/workflows/{key}/draft', { path: { key: key.value as string }, body: { name: base.name, definition: asBody(base.definition) } });
    toast(`Draft started from v${base.version}`);
    await afterChange(key.value, 'draft');
    tab.value = 'edit';
  } catch (err) { toast(describeError(err), 'err'); }
}

async function saveDraft(quiet = false): Promise<boolean> {
  let definition: Definition;
  try { definition = JSON.parse(text.value) as Definition; } catch (err) { toast(`Not valid JSON: ${(err as Error).message}`, 'err'); return false; }
  try {
    await api.put('/workflows/{key}/draft', { path: { key: key.value as string }, body: { name: name.value.trim(), definition: asBody(definition) } });
    defs.delete('draft');
    savedText.value = text.value;
    savedName.value = name.value;
    if (!quiet) toast('Draft saved');
    return true;
  } catch (err) { toast(describeError(err), 'err'); return false; }
}

async function askPublish() {
  let draftDef: Definition;
  try { draftDef = JSON.parse(text.value) as Definition; } catch (err) { toast(`Not valid JSON: ${(err as Error).message}`, 'err'); return; }
  let base: Definition | null = null;
  try { if (latest.value !== undefined) base = (await getVersion(latest.value)).definition; } catch (err) { toast(describeError(err), 'err'); return; }
  publishing.value = { diff: diffDefinitions(base, draftDef), latest: latest.value };
}

async function publish() {
  publishing.value = null;
  if (!await saveDraft(true)) return;
  try {
    const { data } = await api.post('/workflows/{key}/draft/publish', { path: { key: key.value as string } });
    toast(`Published v${data.version}`);
    await afterChange(key.value, Number(data.version));
    tab.value = 'overview';
  } catch (err) { toast(describeError(err), 'err'); }
}

async function discard() {
  if (!await confirmDialog({ title: 'Discard the draft?', message: 'Unsaved and saved draft changes are lost.', okLabel: 'Discard draft', danger: true })) return;
  try {
    await api.delete('/workflows/{key}/draft', { path: { key: key.value as string } });
    toast('Draft discarded');
    savedText.value = text.value;
    await afterChange(key.value);
  } catch (err) { toast(describeError(err), 'err'); }
}

// ---- Job types ----

async function jtSaved(n: string, isNew: boolean) {
  jtDialog.value = null;
  toast(isNew ? `${n} added: dispatch can now create these jobs` : `${n} saved`);
  await afterChange(key.value);
  tab.value = 'types';
}
async function toggleType(t: JobType) {
  const on = !t.active;
  if (!on && !await confirmDialog({ title: `Switch off ${t.name}?`, message: `No new ${t.name} jobs can be created. Jobs already open carry on.`, okLabel: 'Switch off job type', danger: true })) return;
  try {
    await api.patch('/job-types/{key}', { path: { key: t.key }, body: { active: on } });
    toast(`${t.name} switched ${on ? 'on' : 'off'}`);
    await afterChange(key.value);
    tab.value = 'types';
  } catch (err) { toast(describeError(err), 'err'); }
}
async function removeType(t: JobType) {
  if (!await confirmDialog({ title: `Delete the job type ${t.name}?`, message: 'This can’t be undone.', okLabel: 'Delete job type', danger: true })) return;
  try {
    await api.delete('/job-types/{key}', { path: { key: t.key } });
    toast(`${t.name} deleted`);
    await afterChange(key.value);
    tab.value = 'types';
  } catch (err) { toast(describeError(err), 'err'); }
}

// ---- Ctrl+S saves the draft while the Edit draft tab is open ----

function onKey(e: KeyboardEvent) {
  if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 's') {
    if (!props.active || !key.value || tab.value !== 'edit' || !hasDraft.value) return;
    e.preventDefault();
    (document.activeElement as HTMLElement | null)?.blur?.();
    void saveDraft();
  }
}
onMounted(async () => {
  document.addEventListener('keydown', onKey);
  const want = new URLSearchParams(location.search).get('workflow') ?? props.workflows[0]?.key;
  if (want && props.workflows.some((w) => w.key === want)) await select(want);
});
onBeforeUnmount(() => document.removeEventListener('keydown', onKey));
</script>

<template>
  <main class="admin">
    <aside class="wf-list" aria-labelledby="wf-list-title">
      <div class="wf-list-head">
        <h2 id="wf-list-title">Workflows</h2>
        <button id="new-workflow" type="button" class="link-button small" @click="openNew">New workflow…</button>
      </div>
      <ul id="workflows" class="plain">
        <li v-for="w in workflows" :key="w.key">
          <button type="button" :aria-current="w.key === key" @click="open(w.key)">
            {{ w.name }}
            <span class="meta" :class="{ retired: lifecycle(w) === 'retired' }">{{ listStatus(w) }}</span>
            <span v-if="lifecycle(w) !== 'retired' && jobTypesNote(w)" class="meta">{{ jobTypesNote(w) }}</span>
          </button>
        </li>
        <li v-if="!workflows.length" class="empty small">No workflows yet. Create one with New workflow.</li>
      </ul>
    </aside>

    <section class="wf-main" aria-live="polite">
      <div v-if="!wf" id="empty" class="empty">Pick a workflow on the left, or create one with <strong>New workflow</strong>.</div>
      <div v-else id="detail">
        <div class="wf-head">
          <div>
            <h2 id="wf-title">{{ wf.name }}</h2>
            <p id="wf-sub" class="muted small">{{ wf.key }}</p>
          </div>
          <div class="wf-actions">
            <span v-if="stage !== 'published'" id="wf-status" class="status-pill" :class="stage">{{ stage === 'retired' ? 'Retired: no new jobs' : 'Not published yet' }}</span>
            <label class="inline">Version
              <select id="version" :value="String(selected)" @change="onVersion">
                <option v-for="v in published" :key="String(v.version)" :value="String(v.version)">v{{ v.version }} · {{ v.status === 'retired' ? 'retired' : `published ${fmtDateTime(String(v.publishedAt))}` }}</option>
                <option v-if="hasDraft && !published.length" value="draft">Draft (unpublished)</option>
              </select>
            </label>
            <MoreMenu :label="`More for ${wf.name}`">
              <button v-if="stage === 'published'" id="retire-wf" type="button" role="menuitem" class="danger" @click="retire">Retire workflow…</button>
              <button v-if="stage === 'retired'" id="restore-wf" type="button" role="menuitem" @click="restore">Restore workflow</button>
              <button id="delete-wf" type="button" role="menuitem" class="danger" @click="remove">Delete workflow…</button>
            </MoreMenu>
          </div>
        </div>

        <TabBar v-model="tab" :tabs="tabs" />

        <section v-show="tab === 'overview'"><OverviewTab :def="row?.definition ?? null" :lookups="lookups" /></section>
        <section v-show="tab === 'edit'">
          <DraftEditor
            v-model:text="text" v-model:name="name" :workflow-key="wf.key" :has-draft="hasDraft" :shown-version="row?.version ?? null" :lookups="lookups"
            :load-stamp="loadStamp" :dirty="dirty" @start="startDraft" @save="saveDraft()" @discard="discard" @publish="askPublish"
          />
        </section>
        <section v-show="tab === 'jobs'"><InflightTab :workflow-key="wf.key" :versions="versions" :stamp="inflightStamp" :get-definition="async (v) => (await getVersion(v)).definition" /></section>
        <section v-show="tab === 'types'">
          <JobTypesTab :job-types="jobTypes" :workflow-key="wf.key" :locked="stage !== 'published'" @add="jtDialog = { jobType: null }" @edit="jtDialog = { jobType: $event }" @toggle="toggleType" @remove="removeType" />
        </section>
      </div>
    </section>

    <NewWorkflowDialog v-if="newOpen" :workflows="workflows" @cancel="newOpen = false" @created="newCreated" />
    <JobTypeDialog v-if="jtDialog" :job-type="jtDialog.jobType" :workflows="workflows" :workflow-key="key" @cancel="jtDialog = null" @saved="jtSaved" />
    <PublishDialog v-if="publishing" :diff="publishing.diff" :latest="publishing.latest" @cancel="publishing = null" @publish="publish" />
  </main>
</template>
