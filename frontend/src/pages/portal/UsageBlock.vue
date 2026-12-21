<script setup lang="ts">
// Time & materials entered on this job.
import { deleteUsage, editUsage } from './actions';
import { computed } from 'vue';
import type { QueuedCommand } from './offline';
import { state } from './store';
import type { FullJob, UsageEntry } from './types';

const props = defineProps<{ job: FullJob; usage: UsageEntry[]; queued: QueuedCommand[] }>();
// Entries added with no signal are not on the server yet: list them here too, with the same chip a queued note gets.
const newEntries = computed(() => props.queued.filter((c) => c.type === 'recordUsage').map((c) => {
  const p = (c.payload ?? {}) as { code?: string; quantity?: number; workDate?: string; worker?: string | null };
  return { id: c.id, code: p.code ?? '', quantity: p.quantity ?? 0, workDate: p.workDate ?? '', worker: p.worker ?? '', unit: state.codes.find((x) => x.code === p.code)?.unit ?? '' };
}));
const editQueued = (id: string) => props.queued.some((c) => c.type === 'updateUsage' && c.usageId === id);
const codeName = (code: string) => state.codes.find((c) => c.code === code)?.name ?? '';
</script>

<template>
  <section class="card-block">
    <header>
      <h3>Time &amp; materials</h3>
      <button type="button" class="small" @click="editUsage(job)">Add entry</button>
    </header>
    <div v-if="usage.length || newEntries.length" class="table-wrap">
      <table class="mini">
        <thead><tr><th v-for="h in ['Date', 'Code', 'Qty', 'Worker', 'Status', '']" :key="h">{{ h }}</th></tr></thead>
        <tbody>
          <tr v-for="u in newEntries" :key="u.id" class="queued-usage">
            <td>{{ u.workDate }}</td>
            <td :title="codeName(u.code)">{{ u.code }}</td>
            <td>{{ u.quantity }} {{ u.unit }}</td>
            <td colspan="3"><span class="cm-badge pending">Waiting for signal</span>{{ u.worker ? ` · ${u.worker}` : '' }}</td>
          </tr>
          <tr v-for="u in usage" :key="u.id" :data-usage-id="u.id">
            <td>{{ u.workDate }}</td>
            <td :title="codeName(u.code)">{{ u.code }}</td>
            <td>{{ u.quantity }} {{ u.unit }}</td>
            <td>{{ u.worker ?? '' }}</td>
            <td :class="`status-${u.status}`">{{ u.status }}<div v-if="u.status === 'rejected'" class="small">{{ u.reviewNote }}</div><div v-if="editQueued(u.id)"><span class="cm-badge pending">Waiting for signal</span></div></td>
            <td>
              <template v-if="!(u.status === 'approved' || u.submittedBy !== state.me?.clientId)">
                <button class="small" type="button" @click="editUsage(job, u)">{{ u.status === 'rejected' ? 'Fix entry…' : 'Edit entry…' }}</button>{{ ' ' }}
                <button class="small danger" type="button" @click="deleteUsage(job, u)">Delete entry…</button>
              </template>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <p v-else class="empty">No entries yet. Record labor, equipment, materials and footage as you go.</p>
  </section>
</template>
