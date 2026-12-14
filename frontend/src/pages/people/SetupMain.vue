<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { api, type Answer } from '@/shared/api';
import { useMe } from '@/shared/app';
import TabBar, { type TabItem } from '@/shared/components/TabBar.vue';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';
import CrewsTab from './CrewsTab.vue';
import DirectoryTab from './DirectoryTab.vue';
import PeopleTab from './PeopleTab.vue';

export type Person = Answer<'/clients', 'get'>['items'][number];
export type CrewRow = Answer<'/crews', 'get'>['items'][number];
export type Department = Answer<'/departments', 'get'>['items'][number];
export type Org = Answer<'/orgs', 'get'>['items'][number];

const me = useMe();
const canPeople = me.scopes.includes('admin:clients');

const people = ref<Person[]>([]);
const crews = ref<CrewRow[]>([]);
const departments = ref<Department[]>([]);
const orgs = ref<Org[]>([]);
const scopes = ref<string[]>([]);

const TABS = ['people', 'crews', 'departments', 'orgs'];
const fromHash = () => (TABS.includes(location.hash.slice(1)) ? location.hash.slice(1) : 'people');
const tab = ref(fromHash());
const pick = (key: string) => { tab.value = key; history.replaceState(null, '', `#${key}`); };

async function load() {
  try {
    const [c, d, o, p, s] = await Promise.all([
      api.get('/crews'), api.get('/departments'), api.get('/orgs'),
      canPeople ? api.get('/clients') : Promise.resolve(null),
      canPeople ? api.get('/scopes') : Promise.resolve(null),
    ]);
    crews.value = c.data.items;
    departments.value = d.data.items;
    orgs.value = o.data.items;
    people.value = p?.data.items ?? [];
    scopes.value = s?.data.items ?? [];
  } catch (err) {
    toast(describeError(err), 'err');
  }
}
onMounted(load);

const tabs = computed<TabItem[]>(() => [
  { key: 'people', label: 'People', count: canPeople ? `(${people.value.filter((p) => p.active).length})` : '' },
  { key: 'crews', label: 'Crews', count: `(${crews.value.filter((c) => c.active).length})` },
  { key: 'departments', label: 'Departments', count: `(${departments.value.length})` },
  { key: 'orgs', label: 'Companies', count: `(${orgs.value.length})` },
]);
</script>

<template>
  <main class="setup page">
    <TabBar :model-value="tab" :tabs="tabs" @update:model-value="pick" />
    <PeopleTab v-show="tab === 'people'" :people="people" :crews="crews" :departments="departments" :orgs="orgs" :scopes="scopes" :can-people="canPeople" :me-id="me.clientId" @changed="load" />
    <CrewsTab v-show="tab === 'crews'" :people="people" :crews="crews" :departments="departments" :orgs="orgs" :can-people="canPeople" @changed="load" />
    <DirectoryTab v-show="tab === 'departments'" kind="department" :departments="departments" :orgs="orgs" :people="people" :crews="crews" @changed="load" />
    <DirectoryTab v-show="tab === 'orgs'" kind="org" :departments="departments" :orgs="orgs" :people="people" :crews="crews" @changed="load" />
  </main>
</template>
