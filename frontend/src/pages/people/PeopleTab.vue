<script setup lang="ts">
import { computed, ref } from 'vue';
import { api } from '@/shared/api';
import CalendarLinkDialog from '@/shared/components/CalendarLinkDialog.vue';
import MoreMenu from '@/shared/components/MoreMenu.vue';
import { confirmDialog } from '@/shared/dialogs';
import { attempt } from '@/shared/guard';
import { toast } from '@/shared/toast';
import type { CrewRow, Department, Org, Person } from './SetupMain.vue';
import CodeDialog from './CodeDialog.vue';
import DevicesDialog from './DevicesDialog.vue';
import PasswordDialog from './PasswordDialog.vue';
import PersonDialog from './PersonDialog.vue';
import SecretDialog from './SecretDialog.vue';
import { roleLabel } from './roles';

const props = defineProps<{ people: Person[]; crews: CrewRow[]; departments: Department[]; orgs: Org[]; scopes: string[]; canPeople: boolean; meId: string }>();
const emit = defineEmits<{ changed: [] }>();

const search = ref('');
const showOff = ref(false);
const editing = ref<{ person: Person | null } | null>(null);
const secret = ref<{ name: string; id: string; secret: string } | null>(null);
const code = ref<{ name: string; code: string; link: string; expiresAt: string } | null>(null);
const devices = ref<Person | null>(null);
const calendarFor = ref<Person | null>(null);
const passwordFor = ref<Person | null>(null);

const deptName = (k: string) => props.departments.find((d) => d.key === k)?.name ?? k;
const orgName = (id: string | null) => props.orgs.find((o) => o.id === id)?.name ?? '—';
const crewsOf = (id: string) => props.crews.filter((c) => c.members.some((m) => m.clientId === id));

const rows = computed(() => {
  const q = search.value.trim().toLowerCase();
  return props.people
    .filter((p) => showOff.value || p.active)
    .filter((p) => !q || [p.name, roleLabel(p.role), orgName(p.orgId), ...p.departments.map(deptName), ...crewsOf(p.id).map((c) => c.name)].join(' ').toLowerCase().includes(q))
    .sort((a, b) => Number(b.active) - Number(a.active) || a.name.localeCompare(b.name));
});

async function issueCode(p: Person) {
  const r = await attempt(async () => (await api.post('/clients/{id}/sign-in-codes', { path: { id: p.id } })).data);
  if (!r) return;
  code.value = { name: p.name, code: r.value.code, link: new URL(r.value.link, location.origin).href, expiresAt: r.value.expiresAt };
}

async function resetSecret(p: Person) {
  if (!await confirmDialog({
    title: `Reset ${p.name}'s secret?`,
    message: 'Their current secret stops working now, and they\'re signed out on every device; they\'ll need the new secret or a sign-in code to sign in again.',
    okLabel: 'Reset secret', danger: true,
  })) return;
  const r = await attempt(async () => (await api.post('/clients/{id}/secret', { path: { id: p.id } })).data);
  if (r) secret.value = { name: r.value.client.name, id: r.value.client.id, secret: r.value.secret };
}

async function setActive(p: Person, active: boolean) {
  const ok = await confirmDialog(active
    ? { title: `Reactivate ${p.name}?`, message: 'They can sign in again with their current secret.', okLabel: 'Reactivate person' }
    : { title: `Deactivate ${p.name}?`, message: 'They can\'t sign in any more and are signed out on every device. Their history stays.', okLabel: 'Deactivate person', danger: true });
  if (!ok) return;
  if (await attempt(() => api.patch('/clients/{id}', { path: { id: p.id }, body: { active } }), `${p.name} ${active ? 'reactivated' : 'deactivated'}`)) emit('changed');
}

async function copyId(p: Person) {
  try {
    await navigator.clipboard.writeText(p.id);
    toast(`Copied ${p.name}'s client ID`);
  } catch {
    toast(`${p.name}'s client ID: ${p.id}`, 'warn');
  }
}

function saved(name: string, created: { client: { id: string; name: string }; secret: string } | null) {
  editing.value = null;
  if (created) secret.value = { name: created.client.name, id: created.client.id, secret: created.secret };
  else toast(`${name} saved`);
  emit('changed');
}
</script>

<template>
  <section data-panel="people">
    <div class="toolbar">
      <input id="people-search" v-model="search" type="search" placeholder="Search name, role, company…">
      <label class="inline"><input id="show-inactive" v-model="showOff" type="checkbox"> Show deactivated people</label>
      <span class="spacer" />
      <button id="add-person" class="primary" type="button" :disabled="!canPeople" @click="editing = { person: null }">Add person…</button>
    </div>
    <p v-if="!canPeople" id="people-note" class="muted small">Managing people needs the admin:clients permission, which this sign-in does not have.</p>
    <div class="table-wrap"><table class="grid people-table">
      <thead><tr><th>Name</th><th>Role</th><th>Company</th><th>Departments</th><th>Crews</th><th /></tr></thead>
      <tbody id="people">
        <tr v-for="p in rows" :key="p.id" :class="{ inactive: !p.active }">
          <td class="who">
            <strong>{{ p.name }}</strong><span v-if="p.id === meId" class="muted small"> (you)</span>
            <span v-if="!p.active" class="tag off">deactivated</span>
            <div v-if="p.loginName" class="muted small">Signs in as <code>{{ p.loginName }}</code></div>
          </td>
          <td class="role">{{ roleLabel(p.role) }}</td>
          <td class="org">{{ p.orgId ? orgName(p.orgId) : '' }}</td>
          <td>
            <span v-for="d in p.departments" :key="d" class="tag">{{ deptName(d) }}</span>
          </td>
          <td>
            <span v-for="c in crewsOf(p.id)" :key="c.id" class="tag" :class="{ lead: c.members.find((m) => m.clientId === p.id)?.isLead }">{{ c.name }}</span>
          </td>
          <td class="row-actions">
            <button class="small" type="button" :aria-label="`Edit ${p.name}`" @click="editing = { person: p }">Edit…</button>
            <MoreMenu :label="`More for ${p.name}`">
              <template v-if="p.role !== 'service'">
                <button type="button" role="menuitem" :disabled="!p.active" @click="passwordFor = p">{{ p.hasPassword ? 'Reset password…' : 'Set password…' }}</button>
                <button type="button" role="menuitem" :disabled="!p.active" @click="issueCode(p)">Issue sign-in code…</button>
                <button type="button" role="menuitem" @click="devices = p">View devices…</button>
                <button type="button" role="menuitem" :disabled="!p.active" @click="calendarFor = p">Calendar link…</button>
              </template>
              <button type="button" role="menuitem" @click="copyId(p)">Copy client ID</button>
              <hr>
              <button type="button" role="menuitem" class="danger" :disabled="!p.active" @click="resetSecret(p)">Reset secret…</button>
              <button v-if="p.id !== meId" type="button" role="menuitem" :class="{ danger: p.active }" @click="setActive(p, !p.active)">{{ p.active ? 'Deactivate person…' : 'Reactivate person…' }}</button>
            </MoreMenu>
          </td>
        </tr>
        <tr v-if="!rows.length"><td colspan="6" class="empty">{{ canPeople ? (search.trim() ? 'Nobody matches this search.' : 'No people yet. Add the first with Add person.') : '' }}</td></tr>
      </tbody>
    </table></div>

    <PersonDialog v-if="editing" :person="editing.person" :orgs="orgs" :departments="departments" :scopes="scopes" @cancel="editing = null" @saved="saved" />
    <SecretDialog v-if="secret" :name="secret.name" :client-id="secret.id" :secret="secret.secret" @done="secret = null" />
    <CodeDialog v-if="code" :name="code.name" :code="code.code" :link="code.link" :expires-at="code.expiresAt" @done="code = null" />
    <PasswordDialog v-if="passwordFor" :person="passwordFor" @cancel="passwordFor = null" @saved="(n) => { passwordFor = null; toast(`Password set for ${n}`); emit('changed'); }" />
    <DevicesDialog v-if="devices" :person="devices" @done="devices = null" />
    <CalendarLinkDialog v-if="calendarFor" scope="person" :scope-id="calendarFor.id" :name="calendarFor.name" :self="calendarFor.id === meId" @close="calendarFor = null" />
  </section>
</template>
