<script setup lang="ts">
// Parent and child jobs (a build project and its bore, splice and test jobs). Pick or remove this job's parent.
import { ref } from 'vue';
import { api, ifMatch } from '@/shared/api';
import { confirmDialog } from '@/shared/dialogs';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';
import CardSection from '../CardSection.vue';
import type { Abilities, FullJob, Job, JobListItem } from '../util';

const props = defineProps<{ job: FullJob; parent: Job | null; children: JobListItem[]; can: Abilities }>();
const emit = defineEmits<{ changed: [] }>();
const href = (id: string) => `#job=${encodeURIComponent(id)}`;

const query = ref('');
const results = ref<{ id: string; number: string; title: string }[] | null>(null);
const busy = ref(false);
/** The parent search opens on demand. */
const adding = ref(false);
const vFocus = { mounted: (el: HTMLElement) => el.focus() };

async function search() {
  const q = query.value.trim();
  if (!q) return;
  busy.value = true;
  try {
    const found = (await api.get('/jobs', { query: { q, limit: 8, category: 'open,active,done' } })).data.items;
    const kids = new Set(props.children.map((c) => c.id));
    results.value = found.filter((j) => j.id !== props.job.id && !kids.has(j.id)).map((j) => ({ id: j.id, number: j.number, title: j.title }));
  } catch (err) { toast(describeError(err), 'err'); } finally { busy.value = false; }
}

async function setParent(parentId: string | null, label: string) {
  try {
    await api.patch('/jobs/{id}', { path: { id: props.job.id }, body: { parentId }, headers: ifMatch(props.job.version) });
    toast(label);
    query.value = '';
    results.value = null;
    adding.value = false;
  } catch (err) {
    toast((err as { status?: number }).status === 412 ? 'Someone changed this job while you had it open. Showing the latest; please try again.' : describeError(err), 'err');
  }
  emit('changed');
}

async function removeParent() {
  if (!await confirmDialog({
    title: 'Take this job out of its project?',
    message: `${props.job.number} stays as it is, but is no longer a child of ${props.parent?.number ?? 'its parent'}.`,
    okLabel: 'Remove parent', danger: true,
  })) return;
  await setParent(null, 'Parent removed');
}
</script>

<template>
  <CardSection title="Related jobs">
    <template v-if="can.editJob" #actions>
      <button type="button" class="link-button small" :aria-expanded="adding" @click="adding = !adding">{{ job.parentId ? 'Change parent…' : 'Set parent job…' }}</button>
    </template>
    <p v-if="!job.parentId && !children.length" class="muted">No parent or child jobs.</p>
    <p v-if="job.parentId" class="ref-line">
      <span>Part of <template v-if="parent"><a :href="href(parent.id)">{{ parent.number }}</a> {{ parent.title }}</template><code v-else>{{ job.parentId }}</code></span>
      <button v-if="can.editJob" class="link-button small danger" type="button" @click="removeParent">Remove parent…</button>
    </p>
    <ul v-if="children.length" class="plain">
      <li v-for="c in children" :key="c.id"><a :href="href(c.id)">{{ c.number }}</a> {{ c.title }} <span class="chip stage" :class="`cat-${c.stage.category}`">{{ c.stage.name }}</span></li>
    </ul>
    <template v-if="can.editJob && adding">
      <form class="dep-form" @submit.prevent="search">
        <input v-model="query" v-focus type="search" placeholder="Find the parent job (number or title)" :aria-label="job.parentId ? 'Find a different parent job' : 'Find a parent job'">
        <button class="small" type="submit" :disabled="busy || !query.trim()">Find job</button>
      </form>
      <ul v-if="results" class="plain">
        <li v-for="r in results" :key="r.id" class="ref-line"><span>{{ r.number }} {{ r.title }}</span><button class="small" type="button" @click="setParent(r.id, `Part of ${r.number}`)">Make parent</button></li>
        <li v-if="!results.length" class="muted">No other job matches.</li>
      </ul>
    </template>
  </CardSection>
</template>
