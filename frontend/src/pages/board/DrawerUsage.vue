<script setup lang="ts">
// Time & materials on this job; office roles approve or reject the submitted entries.
import { computed } from 'vue';
import { api } from '@/shared/api';
import { askFields } from '@/shared/dialogs';
import { cap, humanize } from '@/shared/format';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';
import { fmtWorkDate, REVIEWERS, type UsageEntry } from './util';

const props = defineProps<{ usage: UsageEntry[]; role: string }>();
const emit = defineEmits<{ changed: [] }>();
const waiting = computed(() => props.usage.filter((u) => u.status === 'submitted').length);
const canReview = REVIEWERS.includes(props.role);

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
  <section class="section usage">
    <p class="muted small">{{ usage.length ? `${usage.length} entr${usage.length === 1 ? 'y' : 'ies'}${waiting ? `, ${waiting} waiting for review` : ''}.` : 'No time or materials recorded yet. Crews enter them from the field app.' }}</p>
    <ul v-if="usage.length" class="plain-list">
      <li v-for="u in usage" :key="u.id" class="row">
        <div>
          <strong>{{ cap(humanize(u.code)) }}</strong> × {{ u.quantity }} {{ u.unit }}
          <div class="muted small">
            {{ fmtWorkDate(u.workDate) }}{{ u.worker ? ` · ${u.worker}` : '' }} ·
            <span :class="u.status === 'rejected' ? 'bad' : u.status === 'approved' ? 'ok' : ''">{{ cap(humanize(u.status)) }}</span>
            <template v-if="u.reviewNote"> · “{{ u.reviewNote }}”</template>
          </div>
        </div>
        <span v-if="canReview && u.status === 'submitted'" class="row-actions">
          <button class="small" type="button" @click="review(u, 'reject')">Reject…</button>
          <button class="small" type="button" @click="review(u, 'approve')">Approve</button>
        </span>
        <span v-else-if="canReview && u.status === 'approved'" class="row-actions"><button class="small quiet" type="button" @click="review(u, 'reject')">Reopen for review…</button></span>
      </li>
    </ul>
  </section>
</template>
