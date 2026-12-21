<script setup lang="ts">
// Work orders: find any job (/workorders/?filters) and open its full page (/workorders/#job=<id>).
// The route is the hash; the filters are the query string. The list stays mounted while a job is open.
import { onBeforeUnmount, onMounted, ref } from 'vue';
import AppShell from '@/shared/components/AppShell.vue';
import JobList from './JobList.vue';
import JobPage from './JobPage.vue';

import { allowPage } from '@/shared/nav';

const allow = allowPage('workorders');

// #job=<id>, optionally followed by &locate=1 (open the job with its location editor ready: the "Add location" links).
const jobIdFromHash = () => {
  const m = /^#job=([^&]+)/.exec(location.hash);
  return m ? decodeURIComponent(m[1]!) : null;
};
const locateFromHash = () => /^#job=[^&]+&locate=1\b/.test(location.hash);

const jobId = ref<string | null>(jobIdFromHash());
const locate = ref(locateFromHash());
let cameFromList = false;
const onHash = () => {
  const next = jobIdFromHash();
  if (next && !jobId.value) cameFromList = true;
  if (!next) cameFromList = false;
  locate.value = locateFromHash();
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
    login-intro="For the office: dispatchers, department leads and admins."
  >
    <JobList v-show="!jobId" :active="!jobId" />
    <JobPage v-if="jobId" :id="jobId" :locate="locate" @back="goList" @located="locate = false" />
  </AppShell>
</template>
