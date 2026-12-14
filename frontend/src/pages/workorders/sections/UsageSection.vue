<script setup lang="ts">
// Time & materials entered on the job; office roles approve or reject submitted entries.
import { computed } from 'vue';
import { api } from '@/shared/api';
import { askFields } from '@/shared/dialogs';
import { cap, humanize } from '@/shared/format';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';
import CardSection from '../CardSection.vue';
import type { Abilities, UsageEntry } from '../util';

const props = defineProps<{ usage: UsageEntry[] | null; can: Abilities }>();
const emit = defineEmits<{ changed: [] }>();

const waiting = computed(() => (props.usage ?? []).filter((u) => u.status === 'submitted').length);
const title = computed(() => `Time & materials${props.usage?.length ? ` (${props.usage.length}${waiting.value ? `, ${waiting.value} to review` : ''})` : ''}`);

async function review(u: UsageEntry, decision: 'approve' | 'reject') {
  let note: string | null = null;
  if (decision === 'reject') {
    const v = await askFields(`Reject ${humanize(u.code)} × ${u.quantity}`, [{ name: 'note', label: 'Why? The person who entered it sees this.', type: 'textarea', required: true }], { okLabel: 'Reject entry' });
    const text = typeof v?.note === 'string' ? v.note.trim() : '';
    if (!text) return;
    note = text;
  }
  try {
    await api.post('/usage/{id}/review', { path: { id: u.id }, body: { decision, note } });
    toast(`${humanize(u.code)} ${decision === 'approve' ? 'approved' : 'rejected'}`);
  } catch (err) { toast(describeError(err), 'err'); }
  emit('changed');
}
</script>

<template>
  <CardSection v-if="usage === null" title="Time & materials"><p class="muted">Time and materials could not be loaded.</p></CardSection>
  <CardSection v-else :title="title">
    <p v-if="!usage.length" class="muted">None recorded.</p>
    <div v-else class="table-scroll">
      <table class="mini">
        <thead><tr><th v-for="h in ['Date', 'Item', 'Qty', 'Who', 'Status', '']" :key="h" scope="col">{{ h }}</th></tr></thead>
        <tbody>
          <tr v-for="u in usage" :key="u.id">
            <td>{{ u.workDate }}</td>
            <td>{{ cap(humanize(u.code)) }}<span class="muted small block">{{ cap(u.kind) }}</span></td>
            <td class="num">{{ u.quantity }} {{ u.unit }}</td>
            <td>{{ u.worker ?? '—' }}</td>
            <td><span class="chip" :class="`usage-${u.status}`">{{ cap(humanize(u.status)) }}</span><span v-if="u.reviewNote" class="muted small block">{{ u.reviewNote }}</span></td>
            <td class="actions">
              <template v-if="can.reviewUsage && u.status === 'submitted'">
                <button class="small primary" type="button" @click="review(u, 'approve')">Approve</button>{{ ' ' }}
                <button class="small" type="button" @click="review(u, 'reject')">Reject…</button>
              </template>
              <button v-if="can.reviewUsage && u.status === 'approved'" class="small" type="button" @click="review(u, 'reject')">Reopen for review…</button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </CardSection>
</template>
