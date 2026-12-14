<script setup lang="ts">
// Admin: the page tabs (Workflows, Forms, T&M codes) and the lists they share.
import { onBeforeUnmount, onMounted, ref, watchEffect } from 'vue';
import { api } from '@/shared/api';
import TabBar, { type TabItem } from '@/shared/components/TabBar.vue';
import { describeError } from '@/shared/problem';
import type { JobType } from '@/shared/reference';
import { toast } from '@/shared/toast';
import CodesPane from './codes/CodesPane.vue';
import FormsPane from './forms/FormsPane.vue';
import { EMPTY_LOOKUPS, type Lookups, type WorkflowRow } from './workflows/types';
import WorkflowsPane from './workflows/WorkflowsPane.vue';

const PAGES = ['workflows', 'forms', 'codes'];
const tabs: TabItem[] = [{ key: 'workflows', label: 'Workflows' }, { key: 'forms', label: 'Forms' }, { key: 'codes', label: 'T&M codes' }];
const fromHash = () => (PAGES.includes(location.hash.slice(1)) ? location.hash.slice(1) : 'workflows');
const page = ref(fromHash());
const pick = (k: string) => { page.value = k; history.replaceState(null, '', k === 'workflows' ? location.pathname + location.search : `#${k}`); };
watchEffect(() => { document.title = `${tabs.find((t) => t.key === page.value)?.label ?? 'Admin'} · Admin · Fieldline`; });

const workflows = ref<WorkflowRow[] | null>(null);
const jobTypes = ref<JobType[]>([]);
const lookups = ref<Lookups>(EMPTY_LOOKUPS);
const draftDirty = ref(false);
const formEditing = ref(false);

async function loadLists() {
  const [wfs, jts] = await Promise.all([api.get('/workflows'), api.get('/job-types')]);
  workflows.value = wfs.data.items;
  jobTypes.value = jts.data.items;
}

async function loadLookups() {
  const get = async <T,>(f: () => Promise<{ data: { items: T[] } }>): Promise<T[]> => { try { return (await f()).data.items; } catch { return []; } };
  const [departments, targets, forms] = await Promise.all([
    get(() => api.get('/departments')), get(() => api.get('/action-targets')), get(() => api.get('/form-templates')),
  ]);
  lookups.value = { departments, targets, forms, jobTypes: [] };
}

onMounted(async () => {
  try { await Promise.all([loadLists(), loadLookups()]); } catch (err) { toast(describeError(err), 'err'); workflows.value = []; }
});

const guard = (e: BeforeUnloadEvent) => { if (draftDirty.value || formEditing.value) { e.preventDefault(); e.returnValue = ''; } };
onMounted(() => window.addEventListener('beforeunload', guard));
onBeforeUnmount(() => window.removeEventListener('beforeunload', guard));
</script>

<template>
  <div class="page page-tabs"><TabBar :model-value="page" :tabs="tabs" label="Admin sections" @update:model-value="pick" /></div>
  <div class="admin-panels">
    <WorkflowsPane v-if="workflows" v-show="page === 'workflows'" :workflows="workflows" :job-types="jobTypes" :lookups="lookups" :active="page === 'workflows'" :reload="loadLists" @dirty="draftDirty = $event" />
    <main v-show="page === 'forms'" class="page">
      <FormsPane :job-types="jobTypes" @editing="formEditing = $event" @changed="loadLookups" />
    </main>
    <main v-if="page === 'codes'" class="page"><CodesPane /></main>
  </div>
</template>
