<script setup lang="ts">
import { computed } from 'vue';
import { optionList, rolePairs } from '../catalog';
import type { Item, Lookups } from '../types';
import EdChecks from './EdChecks.vue';
import EdInput from './EdInput.vue';
import EdSelect from './EdSelect.vue';

const props = defineProps<{ item: Item; lookups: Lookups }>();
type To = { assignedCrew?: boolean; departments?: string[]; roles?: string[] };

const to = computed(() => (props.item.to ?? {}) as To);
const depts = computed(() => optionList('departments', props.lookups));

function setTo(prop: keyof To, v: unknown) {
  const t = ((props.item.to ??= {}) as Record<string, unknown>);
  if (v === undefined || v === false || (Array.isArray(v) && !v.length)) delete t[prop]; else t[prop] = v;
}
function setFlag(prop: 'urgent', on: boolean) { if (on) props.item[prop] = true; else delete props.item[prop]; }
</script>

<template>
  <div class="small muted">Who to alert</div>
  <label class="inline ve-check"><input type="checkbox" :checked="!!to.assignedCrew" @change="setTo('assignedCrew', ($event.target as HTMLInputElement).checked || undefined)">The crew booked on the job</label>
  <label v-if="depts.length">Departments<EdChecks :options="depts" :current="to.departments ?? []" @update="setTo('departments', $event)" /></label>
  <label>Roles<EdChecks :options="rolePairs()" :current="to.roles ?? []" @update="setTo('roles', $event)" /></label>
  <EdInput :obj="item" prop="message" label="Message" kind="area" :optional="false" hint="You can use {number} {title} {stage} {address} in the message." />
  <label class="inline ve-check"><input type="checkbox" :checked="!!item.urgent" @change="setFlag('urgent', ($event.target as HTMLInputElement).checked)">Urgent</label>
  <EdSelect :obj="item" prop="target" label="Also send to (optional)" :options="optionList('targets', lookups)" none="In-app alert only" hint="A set-up target such as an SMS or email gateway." />
</template>
