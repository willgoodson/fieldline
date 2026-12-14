<script setup lang="ts">
// Where a person is signed in, with sign-out per device or everywhere.
import { onMounted, ref } from 'vue';
import { api, type Answer } from '@/shared/api';
import AppDialog from '@/shared/components/AppDialog.vue';
import { confirmDialog } from '@/shared/dialogs';
import { fmtDateTime, humanize } from '@/shared/format';
import { attempt } from '@/shared/guard';
import { toast } from '@/shared/toast';
import type { Person } from './SetupMain.vue';

type Device = Answer<'/clients/{id}/sessions', 'get'>['items'][number];

const props = defineProps<{ person: Person }>();
const emit = defineEmits<{ done: [] }>();
const METHOD: Record<string, string> = { sign_in_code: 'sign-in code', password: 'login name and password', client_credentials: 'client ID and secret', oidc: 'single sign-on' };

const items = ref<Device[] | null>(null);

async function load() {
  const r = await attempt(async () => (await api.get('/clients/{id}/sessions', { path: { id: props.person.id } })).data);
  if (r) items.value = r.value.items;
}
onMounted(load);

async function signOut(d: Device) {
  if (!await confirmDialog({
    title: `Sign ${props.person.name} out of ${d.deviceLabel ?? 'this device'}?`,
    message: 'They\'ll need a new sign-in code or their secret to sign in there again.',
    okLabel: 'Sign out device', danger: true,
  })) return;
  if (await attempt(() => api.delete('/sessions/{id}', { path: { id: d.id } }), 'Device signed out')) await load();
}

async function signOutAll() {
  if (!await confirmDialog({
    title: `Sign ${props.person.name} out on every device?`,
    message: 'Their secret still works; to stop that too, reset it or deactivate them.',
    okLabel: 'Sign out everywhere', danger: true,
  })) return;
  const r = await attempt(async () => (await api.delete('/clients/{id}/sessions', { path: { id: props.person.id } })).data);
  if (r) {
    toast(`Signed out of ${r.value.revoked} device${r.value.revoked === 1 ? '' : 's'}`);
    await load();
  }
}
</script>

<template>
  <AppDialog id="devices-dialog" class="setup-dialog wide" open :title="`Signed-in devices: ${person.name}`" @close="emit('done')">
    <p class="muted small">Devices stay signed in until they're signed out here, the person signs out, or they go unused for a while. Signing out a device takes effect at once.</p>
    <div class="table-wrap"><table class="grid">
      <thead><tr><th>Device</th><th>Signed in</th><th>Last used</th><th /></tr></thead>
      <tbody id="devices">
        <tr v-if="items === null"><td colspan="4" class="loading">Loading…</td></tr>
        <tr v-else-if="!items.length"><td colspan="4" class="empty">Not signed in on any device with a lasting sign-in.</td></tr>
        <tr v-for="d in items ?? []" :key="d.id">
          <td>
            <strong>{{ d.deviceLabel ?? 'Unnamed device' }}</strong><span v-if="d.current" class="muted small"> (this browser)</span>
            <div class="muted small">with a {{ METHOD[d.method] ?? humanize(d.method) }}</div>
          </td>
          <td>{{ fmtDateTime(d.createdAt) }}</td>
          <td>{{ fmtDateTime(d.lastUsedAt) }}</td>
          <td class="row-actions"><button class="small danger" type="button" @click="signOut(d)">Sign out device…</button></td>
        </tr>
      </tbody>
    </table></div>
    <menu>
      <button id="devices-signout-all" type="button" class="danger" :disabled="!items?.length" @click="signOutAll">Sign out everywhere…</button>
      <button id="close-devices" type="button" class="primary" @click="emit('done')">Close</button>
    </menu>
  </AppDialog>
</template>
