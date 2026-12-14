<script setup lang="ts">
// Time & materials entered on the job: add, fix and withdraw entries; office roles approve or reject submitted ones.
import { computed } from 'vue';
import { api, ifMatch } from '@/shared/api';
import { useMe } from '@/shared/app';
import { askFields, confirmDialog } from '@/shared/dialogs';
import { cap, humanize } from '@/shared/format';
import { describeError } from '@/shared/problem';
import { crews } from '@/shared/reference';
import { toast } from '@/shared/toast';
import CardSection from '../CardSection.vue';
import type { Abilities, UsageEntry } from '../util';

const props = defineProps<{ jobId: string; usage: UsageEntry[] | null; can: Abilities; closed: boolean }>();
const me = useMe();
const emit = defineEmits<{ changed: [] }>();

const waiting = computed(() => (props.usage ?? []).filter((u) => u.status === 'submitted').length);
const title = computed(() => `Time & materials${props.usage?.length ? ` (${props.usage.length}${waiting.value ? `, ${waiting.value} to review` : ''})` : ''}`);

const today = () => new Date().toLocaleDateString('en-CA');
/** Who may fix or withdraw an entry (the API checks too): its submitter, or a reviewer, while it is not approved. */
const mayChange = (u: UsageEntry) => u.status !== 'approved' && (u.submittedBy === me.clientId || props.can.reviewUsage);

async function ask(entry: UsageEntry | null) {
  let codes: { code: string; name: string; unit: string; active: boolean }[];
  try { codes = (await api.get('/usage-codes', { query: { active: true } })).data.items; } catch (err) { toast(describeError(err), 'err'); return null; }
  if (!codes.length) { toast('There are no time & material codes yet. An admin adds them under Admin, Codes.', 'warn'); return null; }
  const options = codes.map((c) => c.code);
  if (entry && !options.includes(entry.code)) options.unshift(entry.code);
  const live = crews.value.filter((c) => c.active);
  const v = await askFields(entry ? 'Fix time & materials entry' : 'Add time & materials', [
    { name: 'code', label: 'Item', type: 'enum', required: true, options, optionLabels: Object.fromEntries(codes.map((c) => [c.code, `${c.code} · ${c.name} (${c.unit})`])) },
    { name: 'quantity', label: 'Quantity', type: 'number', required: true, min: 0 },
    { name: 'workDate', label: 'Work date', type: 'date', required: true },
    { name: 'crewId', label: 'Crew', type: 'enum', required: false, options: live.map((c) => c.id), optionLabels: Object.fromEntries(live.map((c) => [c.id, c.name])) },
    { name: 'worker', label: 'Worker', type: 'text', required: false },
    { name: 'notes', label: 'Notes', type: 'textarea', required: false },
  ], {
    initial: entry ? { code: entry.code, quantity: entry.quantity, workDate: entry.workDate, crewId: entry.crewId ?? '', worker: entry.worker ?? '', notes: entry.notes ?? '' } : { workDate: today() },
    intro: entry?.status === 'rejected' ? `Rejected: ${entry.reviewNote ?? 'no reason given'}. Saving sends it back for review.` : undefined,
    okLabel: entry ? 'Save entry' : 'Add entry',
  });
  if (!v) return null;
  const text = (x: unknown) => (typeof x === 'string' && x.trim() ? x.trim() : null);
  return { code: String(v.code), quantity: Number(v.quantity), workDate: String(v.workDate), crewId: text(v.crewId), worker: text(v.worker), notes: text(v.notes) };
}

async function add() {
  const body = await ask(null);
  if (!body) return;
  try {
    await api.post('/jobs/{id}/usage', { path: { id: props.jobId }, body: { ...body, clientEntryId: crypto.randomUUID() } as never });
    toast('Entry added');
  } catch (err) { toast(describeError(err), 'err'); }
  emit('changed');
}

async function edit(u: UsageEntry) {
  const body = await ask(u);
  if (!body) return;
  try {
    await api.patch('/usage/{id}', { path: { id: u.id }, body: body as never, headers: ifMatch(u.version) });
    toast(u.status === 'rejected' ? 'Entry fixed and sent back for review' : 'Entry saved');
  } catch (err) {
    toast((err as { status?: number }).status === 412 ? 'That entry changed while you had it open. Showing the latest.' : describeError(err), 'err');
  }
  emit('changed');
}

async function remove(u: UsageEntry) {
  if (!await confirmDialog({
    title: `Delete ${humanize(u.code)} × ${u.quantity}?`,
    message: 'The entry no longer counts toward billing or pay. The office can still see that it was deleted.',
    okLabel: 'Delete entry', danger: true,
  })) return;
  try {
    await api.delete('/usage/{id}', { path: { id: u.id } });
    toast('Entry deleted');
  } catch (err) { toast(describeError(err), 'err'); }
  emit('changed');
}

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
    <p v-if="!usage.length" class="empty">Nothing recorded yet. Crews add labor, equipment and materials from the field app{{ can.recordUsage && !closed ? ', or you can add an entry here' : '' }}.</p>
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
                <button class="small primary" type="button" @click="review(u, 'approve')">Approve entry</button>{{ ' ' }}
                <button class="small" type="button" @click="review(u, 'reject')">Reject entry…</button>
              </template>
              <button v-if="can.reviewUsage && u.status === 'approved'" class="small" type="button" @click="review(u, 'reject')">Reopen for review…</button>
              <template v-if="mayChange(u)">
                <button class="small" type="button" @click="edit(u)">{{ u.status === 'rejected' ? 'Fix entry…' : 'Edit entry…' }}</button>{{ ' ' }}
                <button class="small danger" type="button" @click="remove(u)">Delete entry…</button>
              </template>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <p v-if="can.recordUsage && !closed"><button type="button" class="small" @click="add">Add entry…</button></p>
  </CardSection>
</template>
