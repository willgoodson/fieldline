<script setup lang="ts">
import { computed, ref } from 'vue';
import { api } from '@/shared/api';
import { cap, fmtDateTime, humanize } from '@/shared/format';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';
import CardSection from '../CardSection.vue';
import { type Abilities, type FullJob } from '../util';

const props = defineProps<{ job: FullJob; can: Abilities }>();
const emit = defineEmits<{ changed: [] }>();

const KNOWN_HOLDS = ['locate_pending', 'permit_pending', 'customer_unavailable', 'no_access', 'material_backorder', 'weather', 'safety_issue', 'needs_engineering', 'other'];
type Hold = FullJob['holds'][number];

const open = computed(() => props.job.holds.filter((h) => h.open));
const cleared = computed(() => props.job.holds.filter((h) => !h.open));
const type = ref('');
const reason = ref('');

async function put() {
  const t = type.value.trim().toLowerCase().replace(/\s+/g, '_');
  try {
    await api.post('/jobs/{id}/holds', { path: { id: props.job.id }, body: { type: t, reason: reason.value.trim() || null } });
    toast(`${props.job.number}: on hold (${humanize(t)})`);
    type.value = '';
    reason.value = '';
  } catch (err) { toast(describeError(err), 'err'); }
  emit('changed');
}

async function clear(h: Hold) {
  try {
    await api.post('/jobs/{id}/holds/clear', { path: { id: props.job.id }, body: { holdIds: [h.id] } });
    toast(`${props.job.number}: ${humanize(h.type)} cleared`);
  } catch (err) { toast(describeError(err), 'err'); }
  emit('changed');
}
</script>

<template>
  <CardSection :title="`Holds${open.length ? ` (${open.length} open)` : ''}`">
    <ul v-if="open.length" class="plain">
      <li v-for="h in open" :key="h.id" class="hold-line">
        <div>
          <strong>{{ cap(humanize(h.type)) }}</strong>{{ h.reason ? `: ${h.reason}` : '' }}
          <span class="muted small block">Added {{ fmtDateTime(h.createdAt) }}{{ h.createdBy.startsWith('workflow:') ? ' by the workflow' : '' }}{{ h.expectedClearAt ? ` · expected to clear ${fmtDateTime(h.expectedClearAt)}` : '' }}</span>
        </div>
        <button v-if="can.holds" class="small" type="button" @click="clear(h)">Clear hold</button>
      </li>
    </ul>
    <p v-else class="muted">Not on hold.</p>
    <form v-if="can.holds" class="inline-form" @submit.prevent="put">
      <input v-model="type" name="type" list="hold-types" placeholder="Pick or type a hold type" required pattern="[A-Za-z][A-Za-z0-9_ ]*" aria-label="Hold type">
      <input v-model="reason" name="reason" placeholder="Reason (optional)" aria-label="Hold reason" maxlength="500">
      <button class="small" type="submit">Put on hold</button>
    </form>
    <datalist id="hold-types"><option v-for="k in KNOWN_HOLDS" :key="k" :value="k">{{ cap(humanize(k)) }}</option></datalist>
    <details v-if="cleared.length" class="sub">
      <summary>Cleared holds ({{ cleared.length }})</summary>
      <ul class="plain">
        <li v-for="h in cleared" :key="h.id" class="muted small">{{ cap(humanize(h.type)) }}: added {{ fmtDateTime(h.createdAt) }}, cleared {{ fmtDateTime(h.clearedAt) }}{{ h.clearNote ? ` (${h.clearNote})` : '' }}</li>
      </ul>
    </details>
  </CardSection>
</template>
