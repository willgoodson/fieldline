<script setup lang="ts">
// Time & materials entered on this job.
import { deleteUsage, editUsage } from './actions';
import { state } from './store';
import type { FullJob, UsageEntry } from './types';

defineProps<{ job: FullJob; usage: UsageEntry[] }>();
const codeName = (code: string) => state.codes.find((c) => c.code === code)?.name ?? '';
</script>

<template>
  <section class="card-block">
    <header>
      <h3>Time &amp; materials</h3>
      <button type="button" class="small primary" @click="editUsage(job)">Add entry</button>
    </header>
    <div v-if="usage.length" class="table-wrap">
      <table class="mini">
        <thead><tr><th v-for="h in ['Date', 'Code', 'Qty', 'Worker', 'Status', '']" :key="h">{{ h }}</th></tr></thead>
        <tbody>
          <tr v-for="u in usage" :key="u.id" :data-usage-id="u.id">
            <td>{{ u.workDate }}</td>
            <td :title="codeName(u.code)">{{ u.code }}</td>
            <td>{{ u.quantity }} {{ u.unit }}</td>
            <td>{{ u.worker ?? '' }}</td>
            <td :class="`status-${u.status}`">{{ u.status }}<div v-if="u.status === 'rejected'" class="small">{{ u.reviewNote }}</div></td>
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
