<script setup lang="ts">
// The other systems' records this job is linked to (BSS order, 811 ticket, GIS feature): link a new one, unlink a wrong one.
import { ref } from 'vue';
import { api } from '@/shared/api';
import { confirmDialog } from '@/shared/dialogs';
import { fmtDateTime } from '@/shared/format';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';
import CardSection from '../CardSection.vue';
import type { Abilities, FullJob } from '../util';

const props = defineProps<{ job: FullJob; can: Abilities }>();
const emit = defineEmits<{ changed: [] }>();
const system = ref('');
const externalId = ref('');

async function link() {
  try {
    await api.post('/jobs/{id}/external-refs', { path: { id: props.job.id }, body: { system: system.value.trim(), externalId: externalId.value.trim() } });
    toast(`${props.job.number}: linked to ${system.value.trim()}:${externalId.value.trim()}`);
    system.value = '';
    externalId.value = '';
  } catch (err) { toast(describeError(err), 'err'); }
  emit('changed');
}

async function unlink(r: FullJob['externalRefs'][number]) {
  if (!await confirmDialog({
    title: `Unlink ${r.system}:${r.externalId}?`,
    message: 'The job stays as it is; it just stops pointing at that record, and updates from that system will no longer find it. You can link it again.',
    okLabel: 'Unlink record', danger: true,
  })) return;
  try {
    await api.delete('/jobs/{id}/external-refs/{system}/{externalId}', { path: { id: props.job.id, system: r.system, externalId: r.externalId } });
    toast('Unlinked');
  } catch (err) { toast(describeError(err), 'err'); }
  emit('changed');
}
</script>

<template>
  <CardSection title="External records">
    <ul v-if="job.externalRefs.length" class="plain">
      <li v-for="r in job.externalRefs" :key="`${r.system}:${r.externalId}`" class="ref-line">
        <div>
          <span class="chip">{{ r.system }}</span>{{ ' ' }}<code>{{ r.externalId }}</code>
          <span class="muted small block">Synced {{ fmtDateTime(r.syncedAt) }}</span>
        </div>
        <button v-if="can.linkRecords" class="small danger" type="button" @click="unlink(r)">Unlink record…</button>
      </li>
    </ul>
    <p v-else class="muted">Not linked to other systems.</p>
    <form v-if="can.linkRecords" class="ref-form" @submit.prevent="link">
      <input v-model="system" required maxlength="50" placeholder="System (bss, gis, 811…)" aria-label="System">
      <input v-model="externalId" required maxlength="200" placeholder="Record id" aria-label="Record id">
      <button class="small" type="submit">Link record</button>
    </form>
  </CardSection>
</template>
