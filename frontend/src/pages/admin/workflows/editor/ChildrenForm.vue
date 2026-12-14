<script setup lang="ts">
import { optionList, priorityPairs, uniqueKey } from '../catalog';
import { idOf } from '../../identity';
import type { Item, Lookups } from '../types';
import EdInput from './EdInput.vue';
import EdSelect from './EdSelect.vue';

const props = defineProps<{ item: Item; lookups: Lookups }>();
type Child = Record<string, unknown> & { key?: string; title?: string };
const jobs = (): Child[] => (props.item.jobs ??= []) as Child[];

function add() {
  jobs().push({ key: uniqueKey('child', new Set(jobs().map((x) => String(x.key)))), jobType: props.lookups.jobTypes[0]?.key ?? 'job', title: 'Child job' });
}
</script>

<template>
  <div v-for="(j, i) in jobs()" :key="idOf(j)" class="ve-sub">
    <div class="ve-sub-head">
      <strong>{{ j.title || j.key || `Child ${i + 1}` }}</strong>
      <button type="button" class="small" title="Remove this child job" @click="jobs().splice(i, 1)">Remove child job</button>
    </div>
    <EdInput :obj="j" prop="key" label="Key" :optional="false" />
    <EdSelect :obj="j" prop="jobType" label="Job type" :options="optionList('jobTypes', lookups)" />
    <EdInput :obj="j" prop="title" label="Title" :optional="false" />
    <EdInput :obj="j" prop="dependsOn" label="Starts after (child keys, comma separated)" kind="csv" />
    <EdSelect :obj="j" prop="priority" label="Priority" :options="priorityPairs()" none="Same as the parent" />
  </div>
  <button type="button" @click="add">Add child job</button>
</template>
