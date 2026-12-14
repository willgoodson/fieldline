<script setup lang="ts">
// Work orders: find any job (/workorders/?filters) and open its full page (/workorders/#job=<id>).
// The route is the hash; the filters are the query string. The list stays mounted while a job is open.
import { onBeforeUnmount, onMounted, ref } from 'vue';
import AppShell from '@/shared/components/AppShell.vue';
import type { Me } from '@/shared/app';
import JobList from './JobList.vue';
import JobPage from './JobPage.vue';

const OFFICE = ['admin', 'dispatcher', 'department_lead', 'read_only'];
const allow = (me: Me) => (OFFICE.includes(me.role)
  ? null
  : 'This page is for the office: dispatchers, department leads, admins and read-only users. Field techs and contractors: use the Field app.');

const jobIdFromHash = () => {
  const m = /^#job=(.+)$/.exec(location.hash);
  return m ? decodeURIComponent(m[1]!) : null;
};

const jobId = ref<string | null>(jobIdFromHash());
let cameFromList = false;
const onHash = () => {
  const next = jobIdFromHash();
  if (next && !jobId.value) cameFromList = true;
  if (!next) cameFromList = false;
  jobId.value = next;
};

/** Back to the list the person came from keeps its filters and scroll; otherwise open the list fresh. */
function goList() {
  if (cameFromList) history.back();
  else {
    history.pushState(null, '', `${location.pathname}${location.search}`);
    onHash();
  }
}

onMounted(() => window.addEventListener('hashchange', onHash));
onBeforeUnmount(() => window.removeEventListener('hashchange', onHash));
</script>

<template>
  <AppShell
    title="Work orders" current="workorders" app-class="jobs-app" :allow="allow"
    login-intro="Sign in with an API client that has the dispatcher, department lead, admin or read-only role."
  >
    <JobList v-show="!jobId" :active="!jobId" />
    <JobPage v-if="jobId" :id="jobId" @back="goList" />
  </AppShell>
</template>
