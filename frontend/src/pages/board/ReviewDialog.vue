<script setup lang="ts">
// T&M to review, in bulk: approve or reject the ticked entries.
import { ref, watch } from 'vue';
import { api } from '@/shared/api';
import AppDialog from '@/shared/components/AppDialog.vue';
import { askFields } from '@/shared/dialogs';
import { humanize } from '@/shared/format';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';
import { fmtWorkDate, type CrewRow, type UsageEntry } from './util';

const props = defineProps<{ open: boolean; rows: UsageEntry[]; crews: CrewRow[] }>();
const emit = defineEmits<{ close: []; open: [jobId: string]; reviewed: [] }>();

const picked = ref<string[]>([]);
const all = ref(false);
watch(() => props.open, (open) => { if (open) { picked.value = []; all.value = false; } });
watch(() => props.rows, () => { picked.value = picked.value.filter((id) => props.rows.some((r) => r.id === id)); all.value = false; });
const toggleAll = () => { picked.value = all.value ? props.rows.map((r) => r.id) : []; };
const crewName = (id: string | null | undefined) => props.crews.find((c) => c.id === id)?.name;

async function review(decision: 'approve' | 'reject') {
  const ids = [...picked.value];
  if (!ids.length) { toast('Select entries first', 'warn'); return; }
  let note: string | null = null;
  if (decision === 'reject') {
    const v = await askFields(`Reject ${ids.length} entries`, [{ name: 'note', label: `Why are these ${ids.length} entries rejected? The person who entered them sees this note.`, type: 'textarea', required: true }], { okLabel: 'Reject entries' });
    const text = typeof v?.note === 'string' ? v.note.trim() : '';
    if (!text) return;
    note = text;
  }
  try {
    const { data } = await api.post('/usage/review', { body: { ids, decision, note } });
    const failed = data.results.filter((r) => r.error);
    toast(`${ids.length - failed.length} ${decision === 'approve' ? 'approved' : 'rejected'}${failed.length ? `, ${failed.length} not: ${failed[0]!.error!.detail}` : ''}`, failed.length ? 'warn' : '');
  } catch (err) {
    toast(describeError(err), 'err');
  }
  picked.value = [];
  all.value = false;
  emit('reviewed');
}
</script>

<template>
  <AppDialog id="review-dialog" class="wide" :open="open" title="Time & materials to review" @close="emit('close')">
    <form id="review-form" @submit.prevent>
      <p class="muted small">Approved entries go to billing and contractor pay. Rejected ones go back to whoever entered them, with your note.</p>
      <div class="review-tools">
        <label class="inline review-check"><input id="review-all" v-model="all" type="checkbox" :disabled="!rows.length" @change="toggleAll"> Select all</label>
        <span id="review-hint" class="muted small" aria-live="polite">{{ picked.length ? `${picked.length} selected` : rows.length ? 'Tick the entries to approve or reject.' : '' }}</span>
        <span class="spacer" />
        <button id="review-reject" type="button" :disabled="!picked.length" aria-describedby="review-hint" @click="review('reject')">Reject{{ picked.length ? ` ${picked.length}` : '' }}…</button>
        <button id="review-approve" type="button" class="primary" :disabled="!picked.length" aria-describedby="review-hint" @click="review('approve')">Approve{{ picked.length ? ` ${picked.length}` : ' selected' }}</button>
      </div>
      <div class="review-scroll"><table class="review-table">
        <thead><tr><th /><th>Job</th><th>Date</th><th>Item</th><th class="num">Qty</th><th>Who</th><th>Notes</th></tr></thead>
        <tbody id="review-rows">
          <tr v-for="u in rows" :key="u.id" :class="{ picked: picked.includes(u.id) }">
            <td class="pick"><label class="review-check"><input v-model="picked" type="checkbox" :value="u.id" :aria-label="`Select ${u.jobNumber} ${humanize(u.code)}`"></label></td>
            <td><button type="button" class="link" @click="emit('open', u.jobId)">{{ u.jobNumber }}</button></td>
            <td class="nowrap">{{ fmtWorkDate(u.workDate) }}</td>
            <td>{{ humanize(u.code) }}<div class="muted small">{{ humanize(u.kind) }}</div></td>
            <td class="num">{{ u.quantity }} {{ u.unit }}</td>
            <td>{{ u.worker ?? crewName(u.crewId) ?? '—' }}</td>
            <td>{{ u.notes ?? '' }}</td>
          </tr>
          <tr v-if="!rows.length"><td colspan="7" class="empty">All caught up: nothing is waiting for review.</td></tr>
        </tbody>
      </table></div>
      <menu><button type="button" @click="emit('close')">Close</button></menu>
    </form>
  </AppDialog>
</template>
