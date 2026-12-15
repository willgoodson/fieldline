<script setup lang="ts">
// Departments and companies: two near-identical lists (name and key, with counts of people and crews).
import { ref } from 'vue';
import { api } from '@/shared/api';
import CalendarLinkDialog from '@/shared/components/CalendarLinkDialog.vue';
import { confirmDialog } from '@/shared/dialogs';
import { attempt } from '@/shared/guard';
import type { CrewRow, Department, Org, Person } from './SetupMain.vue';
import NameDialog from './NameDialog.vue';

const props = defineProps<{ kind: 'department' | 'org'; departments: Department[]; orgs: Org[]; people: Person[]; crews: CrewRow[] }>();
const emit = defineEmits<{ changed: [] }>();

const editing = ref<{ item: Department | Org | null } | null>(null);
const calendarFor = ref<Department | null>(null);
const isOrg = props.kind === 'org';

const nPeople = (item: Department | Org) => props.people.filter((p) => p.active && ('id' in item ? p.orgId === item.id : p.departments.includes(item.key))).length;
const nCrews = (item: Department | Org) => props.crews.filter((c) => c.active && ('id' in item ? c.orgId === item.id : c.department === item.key)).length;

async function remove(item: Department | Org) {
  if (!await confirmDialog({ title: `Delete ${item.name}?`, message: 'This can\'t be undone. If anything still uses it, it is refused and says what.', okLabel: isOrg ? 'Delete company' : 'Delete department', danger: true })) return;
  const r = await attempt(() => ('id' in item
    ? api.delete('/orgs/{id}', { path: { id: item.id } })
    : api.delete('/departments/{key}', { path: { key: item.key } })), `${item.name} deleted`);
  if (r) emit('changed');
}
</script>

<template>
  <section :data-panel="kind === 'org' ? 'orgs' : 'departments'">
    <div class="toolbar">
      <span v-if="isOrg" class="muted small">Your own company and the contractors you send work to. Contractors only see jobs assigned to them.</span>
      <span v-else class="muted small">Departments own workflow stages and tasks. The key can't change; the name can.</span>
      <span class="spacer" />
      <button :id="isOrg ? 'add-org' : 'add-department'" class="primary" type="button" @click="editing = { item: null }">{{ isOrg ? 'Add company…' : 'Add department…' }}</button>
    </div>
    <div class="table-wrap"><table class="grid">
      <thead><tr><th>{{ isOrg ? 'Company' : 'Department' }}</th><th>{{ isOrg ? 'Kind' : 'Key' }}</th><th class="num">People</th><th class="num">Crews</th><th /></tr></thead>
      <tbody :id="isOrg ? 'orgs' : 'departments'">
        <template v-if="isOrg">
          <tr v-for="o in orgs" :key="o.id">
            <td><strong>{{ o.name }}</strong><div class="muted small">{{ o.key }}</div></td>
            <td>{{ o.kind === 'internal' ? 'Your company' : 'Contractor' }}</td>
            <td class="num">{{ nPeople(o) }}</td>
            <td class="num">{{ nCrews(o) }}</td>
            <td class="row-actions">
              <button class="small" type="button" :aria-label="`Rename company ${o.name}…`" @click="editing = { item: o }">Rename company…</button>
              <button class="small danger" type="button" :aria-label="`Delete company ${o.name}…`" @click="remove(o)">Delete company…</button>
            </td>
          </tr>
          <tr v-if="!orgs.length"><td colspan="5" class="empty">No companies yet. Add your own company first, then the contractors you send work to.</td></tr>
        </template>
        <template v-else>
          <tr v-for="d in departments" :key="d.key">
            <td><strong>{{ d.name }}</strong></td>
            <td class="muted">{{ d.key }}</td>
            <td class="num">{{ nPeople(d) }}</td>
            <td class="num">{{ nCrews(d) }}</td>
            <td class="row-actions">
              <button class="small" type="button" @click="calendarFor = d">Calendar link…</button>
              <button class="small" type="button" :aria-label="`Rename department ${d.name}…`" @click="editing = { item: d }">Rename department…</button>
              <button class="small danger" type="button" :aria-label="`Delete department ${d.name}…`" @click="remove(d)">Delete department…</button>
            </td>
          </tr>
          <tr v-if="!departments.length"><td colspan="5" class="empty">No departments yet. Add the groups that own workflow stages, like Engineering or Splicing.</td></tr>
        </template>
      </tbody>
    </table></div>
    <NameDialog v-if="editing" :kind="kind" :item="editing.item" @cancel="editing = null" @saved="editing = null; emit('changed')" />
    <CalendarLinkDialog v-if="calendarFor" scope="department" :scope-id="calendarFor.key" :name="calendarFor.name" @close="calendarFor = null" />
  </section>
</template>
