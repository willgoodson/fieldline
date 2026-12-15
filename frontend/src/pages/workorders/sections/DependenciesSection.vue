<script setup lang="ts">
// What this job waits on and what waits on it, with add and remove for the people who plan the work.
import { ref, watch } from 'vue';
import { api, type Answer } from '@/shared/api';
import { confirmDialog } from '@/shared/dialogs';
import { cap, humanize } from '@/shared/format';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';
import CardSection from '../CardSection.vue';
import type { Abilities, FullJob } from '../util';

type Deps = Answer<'/jobs/{id}/dependencies', 'get'>;
type Edge = Deps['dependsOn'][number];

const props = defineProps<{ job: FullJob; can: Abilities }>();
const deps = ref<Deps | null>(null);
const failed = ref(false);
const query = ref('');
const results = ref<{ id: string; number: string; title: string }[] | null>(null);
const searching = ref(false);
/** The search for a job to wait on opens on demand. */
const adding = ref(false);
const vFocus = { mounted: (el: HTMLElement) => el.focus() };

async function load() {
  try {
    deps.value = (await api.get('/jobs/{id}/dependencies', { path: { id: props.job.id } })).data;
    failed.value = false;
  } catch { failed.value = true; }
}
watch(() => [props.job.id, props.job.version, props.job.stage.key], load, { immediate: true });

const href = (id: string) => `#job=${encodeURIComponent(id)}`;

async function search() {
  const q = query.value.trim();
  if (!q) return;
  searching.value = true;
  try {
    const found = (await api.get('/jobs', { query: { q, limit: 8, category: 'open,active,done' } })).data.items;
    const taken = new Set([props.job.id, ...(deps.value?.dependsOn ?? []).map((d) => d.jobId)]);
    results.value = found.filter((j) => !taken.has(j.id)).map((j) => ({ id: j.id, number: j.number, title: j.title }));
  } catch (err) { toast(describeError(err), 'err'); } finally { searching.value = false; }
}

async function add(target: { id: string; number: string }) {
  try {
    await api.put('/jobs/{id}/dependencies/{dependsOnId}', { path: { id: props.job.id, dependsOnId: target.id }, body: {} });
    toast(`${props.job.number} now waits for ${target.number}`);
    query.value = '';
    results.value = null;
    adding.value = false;
  } catch (err) { toast(describeError(err), 'err'); }
  await load();
}

async function remove(e: Edge) {
  if (!await confirmDialog({
    title: `Stop waiting for ${e.number}?`,
    message: `${props.job.number} no longer waits for ${e.number}${e.title ? ` (${e.title})` : ''}. A step that needs its dependencies done will no longer count it.`,
    okLabel: 'Remove dependency', danger: true,
  })) return;
  try {
    await api.delete('/jobs/{id}/dependencies/{dependsOnId}', { path: { id: props.job.id, dependsOnId: e.jobId } });
    toast('Dependency removed');
  } catch (err) { toast(describeError(err), 'err'); }
  await load();
}
</script>

<template>
  <CardSection title="Dependencies">
    <template v-if="can.planDependencies && deps" #actions>
      <button type="button" class="link-button small" :aria-expanded="adding" @click="adding = !adding">Add dependency…</button>
    </template>
    <p v-if="failed" class="muted">Dependencies could not be loaded.</p>
    <template v-else-if="deps">
      <h4>Waiting for</h4>
      <ul v-if="deps.dependsOn.length" class="plain">
        <li v-for="e in deps.dependsOn" :key="e.jobId" class="dep-line">
          <div>
            <a :href="href(e.jobId)">{{ e.number }}</a> {{ e.title ?? '' }}
            <span class="chip" :class="e.satisfied ? 'task-done' : 'task-in_progress'">{{ e.satisfied ? 'Done' : cap(humanize(e.category)) }}</span>
            <span v-if="e.note" class="muted small block">{{ e.note }}</span>
          </div>
          <button v-if="can.planDependencies" class="link-button small danger" type="button" :aria-label="`Remove dependency on ${e.number}`" @click="remove(e)">Remove…</button>
        </li>
      </ul>
      <p v-else class="muted">Not waiting for any other job.</p>
      <h4>Holding up</h4>
      <ul v-if="deps.blocking.length" class="plain">
        <li v-for="e in deps.blocking" :key="e.jobId"><a :href="href(e.jobId)">{{ e.number }}</a> {{ e.title ?? '' }}</li>
      </ul>
      <p v-else class="muted">No other job waits for this one.</p>
      <form v-if="can.planDependencies && adding" class="dep-form" @submit.prevent="search">
        <input v-model="query" v-focus type="search" placeholder="Job number or title it waits for" aria-label="Find a job to wait for">
        <button class="small" type="submit" :disabled="searching || !query.trim()">Find job</button>
      </form>
      <ul v-if="results && adding" class="plain">
        <li v-for="r in results" :key="r.id" class="dep-line"><span>{{ r.number }} {{ r.title }}</span><button class="small" type="button" @click="add(r)">Add dependency</button></li>
        <li v-if="!results.length" class="muted">No other job matches.</li>
      </ul>
    </template>
  </CardSection>
</template>
