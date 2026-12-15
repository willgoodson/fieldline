<script setup lang="ts">
// Open holds on the job: each with Clear hold, and Put on hold… which opens a small form in place.
import { computed, nextTick, ref } from 'vue';
import { api } from '@/shared/api';
import { cap, humanize, relTime } from '@/shared/format';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';
import type { FullJob } from './util';

const props = defineProps<{ job: FullJob; canWrite: boolean }>();
const emit = defineEmits<{ changed: [] }>();
type Hold = NonNullable<FullJob['holds']>[number];

// Known types first (workflow guards match on the exact key); a new key is still allowed for one-offs.
// The list shows labels ("Locate pending"); what is typed or picked is stored as its key (locate_pending).
const KNOWN = ['locate_pending', 'permit_pending', 'customer_unavailable', 'no_access', 'material_backorder', 'weather', 'safety_issue', 'needs_engineering', 'other'];
const label = (k: string) => cap(humanize(k));
const open = computed(() => (props.job.holds ?? []).filter((h) => h.open));
const adding = ref(false);
const type = ref('');
const reason = ref('');
const until = ref('');
const busy = ref(false);
const typeBox = ref<HTMLInputElement | null>(null);

async function startAdding() {
  adding.value = true;
  await nextTick();
  typeBox.value?.focus();
}
function stopAdding() {
  adding.value = false;
  type.value = ''; reason.value = ''; until.value = '';
}

async function put() {
  const t = type.value.trim().toLowerCase().replace(/\s+/g, '_');
  busy.value = true;
  try {
    await api.post('/jobs/{id}/holds', {
      path: { id: props.job.id },
      body: { type: t, reason: reason.value.trim() || null, ...(until.value ? { expectedClearAt: new Date(`${until.value}T17:00`).toISOString() } : {}) },
    });
    toast(`${props.job.number}: on hold (${humanize(t)})`);
    stopAdding();
  } catch (err) { toast(describeError(err), 'err'); }
  busy.value = false;
  emit('changed');
}
async function clear(h: Hold) {
  try {
    await api.post('/jobs/{id}/holds/clear', { path: { id: props.job.id }, body: { holdIds: [h.id] } });
    toast(`${props.job.number}: ${humanize(h.type)} cleared`);
  } catch (err) { toast(describeError(err), 'err'); }
  emit('changed');
}
const expected = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString([], { month: 'short', day: 'numeric' }) : '');
</script>

<template>
  <section class="section holds">
    <div class="section-head">
      <h3>Holds</h3>
      <button v-if="canWrite && !adding" class="small quiet" type="button" @click="startAdding">Put on hold…</button>
    </div>
    <ul v-if="open.length" class="plain-list">
      <li v-for="h in open" :key="h.id" class="row hold-row">
        <div>
          <strong>{{ cap(humanize(h.type)) }}</strong>
          <div v-if="h.reason" class="small">{{ h.reason }}</div>
          <div class="muted small">Since {{ relTime(h.createdAt) }}<template v-if="h.expectedClearAt"> · expected to clear {{ expected(h.expectedClearAt) }}</template></div>
        </div>
        <button v-if="canWrite" class="small" type="button" :aria-label="`Clear hold: ${label(h.type)}`" @click="clear(h)">Clear hold</button>
      </li>
    </ul>
    <p v-else-if="!adding" class="muted small">No open holds.</p>
    <form v-if="adding" class="hold-form" @submit.prevent="put" @keydown.esc.stop="stopAdding">
      <label>Hold type
        <input ref="typeBox" v-model="type" name="type" list="hold-types" placeholder="Pick or type, e.g. Locate pending" required pattern="[A-Za-z][A-Za-z0-9_ ]*">
      </label>
      <label><span>Reason <span class="muted">(optional)</span></span>
        <input v-model="reason" name="reason" placeholder="e.g. 811 ticket due Thursday">
      </label>
      <label><span>Expected to clear <span class="muted">(optional)</span></span>
        <input v-model="until" name="until" type="date">
      </label>
      <div class="form-actions">
        <button class="small" type="button" @click="stopAdding">Cancel</button>
        <button class="small" type="submit" :disabled="busy">{{ busy ? 'Saving…' : 'Put on hold' }}</button>
      </div>
    </form>
    <datalist id="hold-types"><option v-for="k in KNOWN" :key="k" :value="label(k)" /></datalist>
  </section>
</template>
