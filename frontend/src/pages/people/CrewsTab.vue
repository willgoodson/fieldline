<script setup lang="ts">
import { computed, reactive, ref } from 'vue';
import { api } from '@/shared/api';
import { confirmDialog } from '@/shared/dialogs';
import { attempt } from '@/shared/guard';
import type { CrewRow, Department, Org, Person } from './SetupMain.vue';
import CrewDialog from './CrewDialog.vue';
import { roleLabel } from './roles';

type Member = CrewRow['members'][number];
const props = defineProps<{ people: Person[]; crews: CrewRow[]; departments: Department[]; orgs: Org[]; canPeople: boolean }>();
const emit = defineEmits<{ changed: [] }>();

const editing = ref<{ crew: CrewRow | null } | null>(null);
const picks = reactive<Record<string, string>>({});

const deptName = (k: string) => props.departments.find((d) => d.key === k)?.name ?? k;
const orgName = (id: string) => props.orgs.find((o) => o.id === id)?.name ?? '—';
const sorted = computed(() => [...props.crews].sort((a, b) => Number(b.active) - Number(a.active) || a.name.localeCompare(b.name)));
const candidates = (c: CrewRow) => {
  const members = new Set(c.members.map((m) => m.clientId));
  return props.people.filter((p) => p.active && !members.has(p.id) && (p.orgId === c.orgId || !p.orgId)).sort((a, b) => a.name.localeCompare(b.name));
};

async function setMember(c: CrewRow, clientId: string, isLead: boolean) {
  if (await attempt(() => api.put('/crews/{id}/members/{clientId}', { path: { id: c.id, clientId }, body: { isLead } }))) emit('changed');
}

async function removeMember(c: CrewRow, m: Member) {
  if (!await confirmDialog({ title: `Take ${m.name} off ${c.name}?`, message: 'They stop seeing this crew\'s jobs.', okLabel: 'Remove from crew', danger: true })) return;
  if (await attempt(() => api.delete('/crews/{id}/members/{clientId}', { path: { id: c.id, clientId: m.clientId } }), `${m.name} removed from ${c.name}`)) emit('changed');
}

async function setActive(c: CrewRow, active: boolean) {
  if (!active && !await confirmDialog({ title: `Deactivate ${c.name}?`, message: 'It can\'t be booked any more. Bookings already made stay.', okLabel: 'Deactivate crew', danger: true })) return;
  if (await attempt(() => api.patch('/crews/{id}', { path: { id: c.id }, body: { active } }), `${c.name} ${active ? 'reactivated' : 'deactivated'}`)) emit('changed');
}

async function remove(c: CrewRow) {
  if (!await confirmDialog({
    title: `Delete ${c.name}?`,
    message: `${c.members.length ? `Its ${c.members.length} member(s) come off it. ` : ''}Only a crew that was never booked can be deleted; one with history has to be deactivated instead. This can't be undone.`,
    okLabel: 'Delete crew', danger: true,
  })) return;
  if (await attempt(() => api.delete('/crews/{id}', { path: { id: c.id } }), `${c.name} deleted`)) emit('changed');
}

function addPicked(c: CrewRow) {
  const id = picks[c.id];
  if (!id) return;
  picks[c.id] = '';
  void setMember(c, id, false);
}
</script>

<template>
  <section data-panel="crews">
    <div class="toolbar">
      <span class="muted small">Crews are who dispatch books onto jobs. Techs see their crew's jobs in the field app.</span>
      <span class="spacer" />
      <button id="add-crew" class="primary" type="button" @click="editing = { crew: null }">Add crew…</button>
    </div>
    <div id="crews" class="cards">
      <p v-if="!crews.length" class="empty">No crews yet. Add one, then add people to it.</p>
      <article v-for="c in sorted" :key="c.id" class="crew-card" :class="{ inactive: !c.active }">
        <h3>{{ c.name }}<span v-if="!c.active" class="tag off">inactive</span></h3>
        <div class="muted small">{{ orgName(c.orgId) }}{{ c.department ? ` · ${deptName(c.department)}` : '' }} · {{ c.key }}</div>
        <ul>
          <li v-for="m in c.members" :key="m.clientId">
            <span>{{ m.name }}</span><span v-if="m.isLead" class="tag lead">lead</span>
            <span class="spacer" />
            <button class="small" type="button" @click="setMember(c, m.clientId, !m.isLead)">{{ m.isLead ? 'Remove lead role' : 'Make lead' }}</button>
            <button class="small danger" type="button" @click="removeMember(c, m)">Remove from crew…</button>
          </li>
          <li v-if="!c.members.length" class="muted small">Nobody on this crew yet: its jobs reach no one in the field app.</li>
        </ul>
        <div v-if="canPeople" class="add-member">
          <select v-model="picks[c.id]" :aria-label="`Add a person to ${c.name}`">
            <option value="">{{ candidates(c).length ? 'Add a person…' : 'No one else in this company' }}</option>
            <option v-for="p in candidates(c)" :key="p.id" :value="p.id">{{ p.name }} · {{ roleLabel(p.role) }}</option>
          </select>
          <button class="small" type="button" @click="addPicked(c)">Add to crew</button>
        </div>
        <footer>
          <button class="small" type="button" @click="editing = { crew: c }">Edit crew…</button>
          <button class="small" :class="{ danger: c.active }" type="button" @click="setActive(c, !c.active)">{{ c.active ? 'Deactivate crew…' : 'Reactivate crew' }}</button>
          <button class="small danger" type="button" title="Only a crew that was never booked can be deleted" @click="remove(c)">Delete crew…</button>
        </footer>
      </article>
    </div>
    <CrewDialog v-if="editing" :crew="editing.crew" :orgs="orgs" :departments="departments" @cancel="editing = null" @saved="editing = null; emit('changed')" />
  </section>
</template>
