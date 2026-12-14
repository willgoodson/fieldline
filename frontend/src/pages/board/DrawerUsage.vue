<script setup lang="ts">
// Time & materials on this job; office roles approve or reject the submitted entries.
import { computed } from 'vue';
import { api } from '@/shared/api';
import { askFields } from '@/shared/dialogs';
import { humanize } from '@/shared/format';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';
import { REVIEWERS, type UsageEntry } from './util';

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
  <div class="section">
    <h3>Time &amp; materials ({{ usage.length }}{{ waiting ? `, ${waiting} to review` : '' }})</h3>
    <ul v-if="usage.length" class="list">
      <li v-for="u in usage" :key="u.id">
        {{ u.workDate }} · {{ humanize(u.code) }} × {{ u.quantity }} {{ u.unit }}{{ u.worker ? ` · ${u.worker}` : '' }} ·
        <span :class="u.status === 'rejected' ? 'bad' : u.status === 'approved' ? 'ok' : 'muted'">{{ humanize(u.status) }}</span>
        <span v-if="u.reviewNote" class="muted"> ({{ u.reviewNote }})</span>
        <span v-if="canReview && u.status === 'submitted'"> <button class="small primary" type="button" @click="review(u, 'approve')">Approve entry</button> <button class="small" type="button" @click="review(u, 'reject')">Reject…</button></span>
        <span v-if="canReview && u.status === 'approved'"> <button class="small" type="button" @click="review(u, 'reject')">Reopen for review…</button></span>
      </li>
    </ul>
    <p v-else class="muted">None recorded.</p>
  </div>
</template>
