<script setup lang="ts">
import { computed, ref } from 'vue';
import { api } from '@/shared/api';
import { humanize } from '@/shared/format';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';
import type { FullJob } from './util';

const props = defineProps<{ job: FullJob }>();
const emit = defineEmits<{ changed: [] }>();
type Hold = NonNullable<FullJob['holds']>[number];

// Known types first (workflow guards match on the exact key); a new key is still allowed for one-offs.
const KNOWN = ['locate_pending', 'permit_pending', 'customer_unavailable', 'no_access', 'material_backorder', 'weather', 'safety_issue', 'needs_engineering', 'other'];
const open = computed(() => (props.job.holds ?? []).filter((h) => h.open));
const type = ref('');
const reason = ref('');

async function put() {
  const t = type.value.trim().toLowerCase().replace(/\s+/g, '_');
  try {
    await api.post('/jobs/{id}/holds', { path: { id: props.job.id }, body: { type: t, reason: reason.value.trim() || null } });
    toast(`${props.job.number}: hold added`);
    type.value = '';
    reason.value = '';
  } catch (err) { toast(describeError(err), 'err'); }
  emit('changed');
}
async function clear(h: Hold) {
  try {
    await api.post('/jobs/{id}/holds/clear', { path: { id: props.job.id }, body: { holdIds: [h.id] } });
    toast(`${props.job.number}: hold cleared`);
  } catch (err) { toast(describeError(err), 'err'); }
  emit('changed');
}
</script>

<template>
  <div class="section">
    <h3>Open holds ({{ open.length }})</h3>
    <ul v-if="open.length" class="list">
      <li v-for="h in open" :key="h.id">{{ humanize(h.type) }}{{ h.reason ? `: ${h.reason}` : '' }} <button class="small" type="button" @click="clear(h)">Clear hold</button></li>
    </ul>
    <p v-else class="muted">None</p>
    <form class="hold-form" @submit.prevent="put">
      <input v-model="type" name="type" list="hold-types" placeholder="Pick or type a hold type" required pattern="[A-Za-z][A-Za-z0-9_ ]*" aria-label="Hold type">
      <input v-model="reason" name="reason" placeholder="reason (optional)" aria-label="Hold reason">
      <button class="small" type="submit">Put on hold</button>
    </form>
    <datalist id="hold-types"><option v-for="k in KNOWN" :key="k" :value="k">{{ humanize(k) }}</option></datalist>
  </div>
</template>
