<script setup lang="ts">
// The job list: search, filters kept in the URL query, "Load more" paging and CSV export.
// It stays mounted while a job page is open (the parent hides it), so filters, rows and scroll position are still
// there when the person comes back.
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { api } from '@/shared/api';
import { useMe } from '@/shared/app';
import { toCsv } from '@/shared/csv';
import { canonicalAddressKey } from './importJobs';
import { addressText, fmtWindow, humanize, relTime } from '@/shared/format';
import { describeError } from '@/shared/problem';
import { crews, departmentName, departments, jobTypeName, jobTypes, loadReference, stages } from '@/shared/reference';
import { toast } from '@/shared/toast';
import { CATEGORIES, defaultFilters, parseSearch, SELECT_KEYS, toQuery, toSearch } from './jobFilters';
import PriorityChip from './PriorityChip.vue';
import SlaChip from './SlaChip.vue';
import NewJobDialog from '../board/NewJobDialog.vue';
import ImportJobsDialog from './ImportJobsDialog.vue';
import { slaInfo, type JobListItem } from './util';

const props = defineProps<{ active: boolean }>();

const me = useMe();
const canCreate = me.scopes.includes('jobs:write') && me.role !== 'read_only';
const newJobOpen = ref(false);
// Import is for the office: people in the field only edit the jobs they are on.
const canImport = canCreate && !['technician', 'contractor'].includes(me.role);
const importOpen = ref(false);
function created(id: string) {
  newJobOpen.value = false;
  void load();
  location.hash = `job=${encodeURIComponent(id)}`;
}

const PAGE = 50;
const EXPORT_MAX = 5000;

const filters = reactive(defaultFilters());
const moreOpen = ref(false);
const items = ref<JobListItem[]>([]);
const cursor = ref<string | null>(null);
const loading = ref(false);
const loadError = ref('');
const status = ref('');
const exporting = ref(false);
let token = 0;
let loadedFor: string | null = null;
let scrollY = 0;

// ---------------------------------------------------------------------------
// URL <-> form <-> API query. The URL is the source of truth: a load always reads it.
// ---------------------------------------------------------------------------

function urlToForm() {
  Object.assign(filters, parseSearch(location.search));
}

function navigate(push: boolean) {
  const search = toSearch(filters);
  if (search === location.search) return;
  history[push ? 'pushState' : 'replaceState'](null, '', `${location.pathname}${search}`);
  void load();
}

let timer: ReturnType<typeof setTimeout> | undefined;
const onSearchInput = () => { clearTimeout(timer); timer = setTimeout(() => navigate(false), 300); };
const onSubmit = () => { clearTimeout(timer); navigate(true); };
const onChange = (e: Event) => { if ((e.target as HTMLElement).id !== 'q') navigate(true); };
function clearFilters() {
  history.pushState(null, '', location.pathname);
  urlToForm();
  void load();
}

/** Anything other than the plain list (search text, a filter, a different sort or status set). */
const filtered = ref(!!location.search);
/** How many filters differ from the plain list, for the Filters button (search text is shown in its own box). */
const activeCount = computed(() => {
  const d = defaultFilters();
  let n = SELECT_KEYS.filter((k) => filters[k]).length;
  if ([...filters.category].sort().join() !== [...d.category].sort().join()) n++;
  if (filters.sort !== d.sort || filters.order) n++;
  return n;
});
const plural = (n: number) => `${n} job${n === 1 ? '' : 's'}`;
const EMPTY_TEXTS = ['No jobs match these filters.', 'No open or active jobs.'];
const summary = () => (items.value.length ? `Showing ${plural(items.value.length)}${cursor.value ? ' (more available)' : ''}.` : location.search ? 'No jobs match these filters.' : 'No open or active jobs.');

async function load({ more = false } = {}) {
  const mine = ++token;
  loading.value = true;
  loadError.value = '';
  if (!more) { items.value = []; cursor.value = null; status.value = 'Loading…'; }
  try {
    const query = toQuery(parseSearch(location.search), { limit: PAGE, ...(more && cursor.value ? { cursor: cursor.value } : {}) });
    const { data } = await api.get('/jobs', { query });
    if (mine !== token) return;
    items.value.push(...data.items);
    cursor.value = data.nextCursor;
    loadedFor = location.search;
    filtered.value = !!location.search;
    status.value = summary();
  } catch (err) {
    if (mine !== token) return;
    status.value = '';
    loadError.value = describeError(err);
  } finally {
    if (mine === token) loading.value = false;
  }
}

// ---------------------------------------------------------------------------
// CSV export
// ---------------------------------------------------------------------------

async function exportCsv() {
  exporting.value = true;
  const all: JobListItem[] = [];
  try {
    let next: string | null = null;
    do {
      const query = toQuery(parseSearch(location.search), { limit: 200, ...(next ? { cursor: next } : {}) });
      const { data } = await api.get('/jobs', { query });
      all.push(...data.items);
      next = data.nextCursor;
      status.value = `Exporting… ${all.length} jobs so far.`;
    } while (next && all.length < EXPORT_MAX);
    const rows = all.slice(0, EXPORT_MAX);
    const types = new Map(jobTypes.value.map((t) => [t.key, t.name]));
    // The columns after Link are there so the file imports back (Import…): the type key, description, the point,
    // and one column per address part and custom field that any of the jobs has.
    const keysOf = (pick: (j: JobListItem) => unknown) => [...new Set(rows.flatMap((j) => {
      const o = pick(j);
      return o && typeof o === 'object' && !Array.isArray(o) ? Object.keys(o) : [];
    }))];
    // One column per address part, under the names the job address uses (postcode, state), whatever spelling a job was saved with.
    const addressOf = (j: JobListItem): Record<string, unknown> => {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries((j.address ?? {}) as Record<string, unknown>)) {
        const c = canonicalAddressKey(k);
        if (!(c in out) || c === k) out[c] = v;
      }
      return out;
    };
    const addressKeys = [...new Set(rows.flatMap((j) => Object.keys(addressOf(j))))];
    const customKeys = keysOf((j) => j.customData).sort();
    const cellOf = (v: unknown) => (v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));
    const point = (j: JobListItem) => {
      const g = j.location as { type?: string; coordinates?: unknown[] } | null;
      return g?.type === 'Point' && Array.isArray(g.coordinates) ? g.coordinates as number[] : null;
    };
    const head = ['Number', 'Title', 'Type', 'Stage', 'Department', 'Status', 'Priority', 'SLA due', 'Overdue', 'On hold', 'Hold types',
      'Next booking crew', 'Next booking start', 'Next booking end', 'Address', 'External refs', 'Created', 'Updated', 'Link',
      'Type key', 'Description', 'Latitude', 'Longitude', ...addressKeys.map((k) => `address.${k}`), ...customKeys.map((k) => `customData.${k}`)];
    const lines = [head, ...rows.map((j) => [
      j.number, j.title, types.get(j.jobType) ?? j.jobType, j.stage.name, j.stage.department ?? '', j.stage.category, j.priority,
      j.stage.slaDueAt ?? '', slaInfo(j)?.cls === 'overdue' ? 'yes' : 'no', j.onHold ? 'yes' : 'no', j.openHoldTypes.join(' '),
      j.nextBooking?.crewName ?? '', j.nextBooking?.windowStart ?? '', j.nextBooking?.windowEnd ?? '', addressText(j.address),
      j.externalRefs.map((r) => `${r.system}:${r.externalId}`).join(' '), j.createdAt, j.updatedAt,
      `${location.origin}/workorders/#job=${j.id}`,
      j.jobType, j.description ?? '', point(j)?.[1] ?? '', point(j)?.[0] ?? '',
      ...addressKeys.map((k) => cellOf(addressOf(j)[k])),
      ...customKeys.map((k) => cellOf((j.customData as Record<string, unknown> | null)?.[k])),
    ])];
    const blob = new Blob([toCsv(lines)], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `jobs-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
    const capped = all.length > EXPORT_MAX || !!next;
    toast(`Exported ${plural(rows.length)}${capped ? ` (the first ${EXPORT_MAX}; narrow the filters for the rest)` : ''}.`, capped ? 'warn' : '');
  } catch (err) {
    toast(`Export failed: ${describeError(err)}`, 'err');
  } finally {
    exporting.value = false;
    if (items.value.length) status.value = summary();
  }
}

// ---------------------------------------------------------------------------
// Options for the filter selects (a value from the URL that is not listed yet is kept, so it still shows)
// ---------------------------------------------------------------------------

const withCurrent = (opts: { value: string; label: string }[], current: string) =>
  current && !opts.some((o) => o.value === current) ? [...opts, { value: current, label: current }] : opts;
const typeOptions = computed(() => withCurrent(jobTypes.value.map((t) => ({ value: t.key, label: `${t.name}${t.active ? '' : ' (switched off)'}` })), filters.jobType));
const departmentOptions = computed(() => withCurrent(departments.value.map((d) => ({ value: d.key, label: d.name })), filters.department));
const crewOptions = computed(() => withCurrent(crews.value.filter((c) => c.active !== false).map((c) => ({ value: c.id, label: c.name })), filters.crewId));
/** Stages grouped by workflow; one key can appear in several workflows, and the filter matches the key. */
const stageGroups = computed(() => {
  const by = new Map<string, { value: string; label: string }[]>();
  for (const s of stages.value) by.set(s.workflow, [...(by.get(s.workflow) ?? []), { value: s.key, label: s.name }]);
  return [...by].map(([workflow, options]) => ({ workflow, options }));
});
const stageUnknown = computed(() => !!filters.stage && !stages.value.some((s) => s.key === filters.stage));

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

const jobHref = (id: string) => `#job=${encodeURIComponent(id)}`;
const openJob = (e: MouseEvent, id: string) => { if (!(e.target as HTMLElement).closest('a')) location.hash = `job=${encodeURIComponent(id)}`; };
const holdText = (types: string[]) => `On hold${types.length ? `: ${humanize(types[0])}` : ''}${types.length > 1 ? ` +${types.length - 1}` : ''}`;

// ---------------------------------------------------------------------------
// Showing and leaving
// ---------------------------------------------------------------------------

function show() {
  document.title = 'Work orders · Fieldline';
  urlToForm();
  if (loadedFor !== location.search || !items.value.length) void load();
  requestAnimationFrame(() => window.scrollTo(0, scrollY));
}

watch(() => props.active, (now, was) => {
  if (now) show();
  else if (was) scrollY = window.scrollY;
}, { flush: 'pre' });

const onPopState = () => { if (props.active) { urlToForm(); if (loadedFor !== location.search) void load(); } };

onMounted(() => {
  void loadReference();
  window.addEventListener('popstate', onPopState);
  urlToForm();
  if (props.active) show();
});
onBeforeUnmount(() => { window.removeEventListener('popstate', onPopState); clearTimeout(timer); });
</script>

<template>
  <main class="list-view page" aria-labelledby="list-title">
    <h2 id="list-title" class="visually-hidden">Find a job</h2>
    <form id="filters" class="filters" role="search" aria-label="Job filters" @submit.prevent="onSubmit" @change="onChange">
      <div class="filter-row main-row">
        <input
          id="q" v-model="filters.q" name="q" type="search" maxlength="100" aria-label="Search jobs"
          placeholder="Search job #, title, address or external id" @input="onSearchInput"
        >
        <button id="toggle-filters" type="button" :aria-expanded="moreOpen" aria-controls="more-filters" :class="{ on: activeCount }" @click="moreOpen = !moreOpen">
          Filters<span v-if="activeCount" class="count">{{ activeCount }}</span>
        </button>
        <button v-if="filtered" id="clear-filters" type="button" class="link-button" @click="clearFilters">Clear</button>
        <span class="spacer" />
        <button v-if="canCreate" id="new-job" type="button" class="primary" @click="newJobOpen = true">Create job…</button>
      </div>
      <div v-show="moreOpen" id="more-filters" class="more-filters">
        <fieldset class="status-row">
          <legend>Status</legend>
          <label v-for="c in CATEGORIES" :key="c" class="inline"><input v-model="filters.category" type="checkbox" name="category" :value="c"> {{ c[0]!.toUpperCase() + c.slice(1) }}</label>
        </fieldset>
        <div class="filter-grid">
          <label>Job type
            <select v-model="filters.jobType" name="jobType"><option value="">Any</option><option v-for="o in typeOptions" :key="o.value" :value="o.value">{{ o.label }}</option></select>
          </label>
          <label>Department
            <select v-model="filters.department" name="department"><option value="">Any</option><option v-for="o in departmentOptions" :key="o.value" :value="o.value">{{ o.label }}</option></select>
          </label>
          <label>Stage
            <select v-model="filters.stage" name="stage">
              <option value="">Any</option>
              <optgroup v-for="g in stageGroups" :key="g.workflow" :label="g.workflow"><option v-for="o in g.options" :key="o.value" :value="o.value">{{ o.label }}</option></optgroup>
              <option v-if="stageUnknown" :value="filters.stage">{{ humanize(filters.stage) }}</option>
            </select>
          </label>
          <label>Priority
            <select v-model="filters.priority" name="priority"><option value="">Any</option><option value="emergency">Emergency</option><option value="high">High</option><option value="normal">Normal</option><option value="low">Low</option></select>
          </label>
          <label>On hold
            <select v-model="filters.onHold" name="onHold"><option value="">Any</option><option value="true">On hold</option><option value="false">Not on hold</option></select>
          </label>
          <label>SLA
            <select v-model="filters.sla" name="sla"><option value="">Any</option><option value="overdue">Overdue</option><option value="due">Due within…</option></select>
          </label>
          <label v-if="filters.sla === 'due'" id="within-wrap">Due within (hours) <input :value="filters.within" name="within" type="number" min="1" max="720" step="1" @input="filters.within = ($event.target as HTMLInputElement).value"></label>
          <label>Booking
            <select v-model="filters.booked" name="booked"><option value="">Any</option><option value="true">Booked</option><option value="false">Needs a crew</option></select>
          </label>
          <label>Crew
            <select v-model="filters.crewId" name="crewId"><option value="">Any</option><option v-for="o in crewOptions" :key="o.value" :value="o.value">{{ o.label }}</option></select>
          </label>
          <label>Created from <input v-model="filters.createdFrom" name="createdFrom" type="date"></label>
          <label>Created to <input v-model="filters.createdTo" name="createdTo" type="date"></label>
          <label>Sort by
            <select id="sort" v-model="filters.sort" name="sort">
              <option value="updated">Last updated</option>
              <option value="slaDue">SLA due</option>
              <option value="priority">Priority</option>
              <option value="created">Created</option>
            </select>
          </label>
          <label>Order
            <select id="order" v-model="filters.order" name="order">
              <option value="">Default</option>
              <option value="asc">Ascending</option>
              <option value="desc">Descending</option>
            </select>
          </label>
        </div>
      </div>
    </form>

    <div class="list-meta">
      <!-- With no jobs the table's empty state says it on screen; the status line still announces it to screen readers. -->
      <p id="list-status" class="muted small" :class="{ 'visually-hidden': !items.length && EMPTY_TEXTS.includes(status) }" role="status" aria-live="polite">{{ status }}</p>
      <span class="list-tools">
        <button v-if="canImport" id="import-csv" type="button" class="link-button small" @click="importOpen = true">Import…</button>
        <button v-if="items.length" id="export-csv" type="button" class="link-button small" :disabled="exporting" @click="exportCsv">{{ exporting ? 'Exporting…' : 'Export CSV' }}</button>
      </span>
    </div>
    <div class="table-wrap">
      <table id="jobs-table" class="jobs-table">
        <thead>
          <tr>
            <th scope="col">Job</th><th scope="col">Title</th><th scope="col">Stage</th><th scope="col">Priority</th>
            <th scope="col">SLA &amp; holds</th><th scope="col">Next booking</th><th scope="col">Address</th><th scope="col">Updated</th>
          </tr>
        </thead>
        <tbody id="jobs-rows">
          <tr v-if="loadError" class="state-row"><td colspan="8" class="error">Could not load jobs: {{ loadError }} <button type="button" class="small" @click="load()">Try again</button></td></tr>
          <tr v-else-if="loading && !items.length" class="state-row"><td colspan="8" class="muted">Loading jobs…</td></tr>
          <tr v-else-if="!items.length" class="state-row">
            <td colspan="8" class="empty">
              <p><strong>{{ filtered ? 'No jobs match these filters.' : 'No open or active jobs.' }}</strong></p>
              <p v-if="filtered" class="empty-actions"><button type="button" @click="clearFilters">Clear filters</button></p>
              <p v-else-if="canCreate" class="muted">Create one with Create job, or tick Done or Cancelled under Filters to see finished jobs.</p>
            </td>
          </tr>
          <tr v-for="job in items" :key="job.id" class="job-row" :class="{ held: job.onHold }" @click="openJob($event, job.id)">
            <td data-label="Job" class="num"><a :href="jobHref(job.id)">{{ job.number }}</a></td>
            <td data-label="Title" class="title">{{ job.title }}<span class="muted small block type">{{ jobTypeName(job.jobType) }}</span></td>
            <td data-label="Stage" class="stage">{{ job.stage.name }}<span v-if="departmentName(job.stage.department)" class="muted small block">{{ departmentName(job.stage.department) }}</span></td>
            <td data-label="Priority" class="chip-cell"><PriorityChip :priority="job.priority" /></td>
            <td data-label="SLA and holds" class="chip-cell flags" :class="{ blank: !slaInfo(job) && !job.onHold }">
              <SlaChip :job="job" />
              <span v-if="job.onHold" class="chip hold" :title="job.openHoldTypes.map(humanize).join(', ')">{{ holdText(job.openHoldTypes) }}</span>
            </td>
            <td data-label="Next booking" class="booking" :class="{ blank: !job.nextBooking && !['open', 'active'].includes(job.stage.category) }">
              <span v-if="job.nextBooking">{{ job.nextBooking.crewName }}<span class="muted small block">{{ fmtWindow(job.nextBooking.windowStart, job.nextBooking.windowEnd) }}</span></span>
              <span v-else-if="['open', 'active'].includes(job.stage.category)" class="muted">Not booked</span>
            </td>
            <td data-label="Address" class="addr" :class="{ blank: !addressText(job.address) }">{{ addressText(job.address) }}</td>
            <td data-label="Updated" class="updated" :title="new Date(job.updatedAt).toLocaleString()">{{ relTime(job.updatedAt) }}</td>
          </tr>
        </tbody>
      </table>
    </div>
    <NewJobDialog :open="newJobOpen" :queue="[]" :items="[]" @close="newJobOpen = false" @created="created" />
    <ImportJobsDialog v-if="importOpen" @close="importOpen = false" @imported="load()" />
    <p class="more-row"><button v-if="cursor" id="load-more" type="button" :disabled="loading" @click="load({ more: true })">Load more</button></p>
  </main>
</template>
