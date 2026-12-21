<script setup lang="ts">
import { computed, reactive, ref } from 'vue';
import { api } from '@/shared/api';
import CalendarLinkDialog from '@/shared/components/CalendarLinkDialog.vue';
import MoreMenu from '@/shared/components/MoreMenu.vue';
import { confirmDialog } from '@/shared/dialogs';
import { attempt } from '@/shared/guard';
import type { CrewRow, Department, Org, Person } from './SetupMain.vue';
import CrewDialog from './CrewDialog.vue';
import { roleLabel } from './roles';

type Member = CrewRow['members'][number];
const props = defineProps<{ people: Person[]; crews: CrewRow[]; departments: Department[]; orgs: Org[]; canPeople: boolean }>();
const emit = defineEmits<{ changed: [] }>();

const editing = ref<{ crew: CrewRow | null } | null>(null);
const calendarFor = ref<CrewRow | null>(null);
const picks = reactive<Record<string, string>>({});
/** The crew whose "add a person" picker is open (one at a time). */
const addingTo = ref<string | null>(null);
const vFocus = { mounted: (el: HTMLElement) => el.focus() };
function startAdd(c: CrewRow) { picks[c.id] = ''; addingTo.value = c.id; }

const FIELD_ROLES = ['technician', 'contractor'];
const deptName = (k: string) => props.departments.find((d) => d.key === k)?.name ?? k;
const orgName = (id: string) => props.orgs.find((o) => o.id === id)?.name ?? '—';
const sorted = computed(() => [...props.crews].sort((a, b) => Number(b.active) - Number(a.active) || a.name.localeCompare(b.name)));
const candidates = (c: CrewRow) => {
  const members = new Set(c.members.map((m) => m.clientId));
  // Only field roles from the crew's own company: office roles (admin, dispatcher, lead, read only) don't work from a crew.
  return props.people.filter((p) => p.active && !members.has(p.id) && FIELD_ROLES.includes(p.role) && p.orgId === c.orgId).sort((a, b) => a.name.localeCompare(b.name));
};

async function setMember(c: CrewRow, clientId: string, isLead: boolean, done?: string) {
  if (await attempt(() => api.put('/crews/{id}/members/{clientId}', { path: { id: c.id, clientId }, body: { isLead } }), done)) emit('changed');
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
  addingTo.value = null;
  void setMember(c, id, false, `${props.people.find((p) => p.id === id)?.name ?? 'Person'} added to ${c.name}`);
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
        <header class="crew-head">
          <div>
            <h3>{{ c.name }}<span v-if="!c.active" class="tag off">inactive</span></h3>
            <div class="muted small">{{ orgName(c.orgId) }}{{ c.department ? ` · ${deptName(c.department)}` : '' }}</div>
          </div>
          <MoreMenu :label="`More for ${c.name}`">
            <button type="button" role="menuitem" @click="editing = { crew: c }">Edit crew…</button>
            <button type="button" role="menuitem" @click="calendarFor = c">Calendar link…</button>
            <hr>
            <button type="button" role="menuitem" :class="{ danger: c.active }" @click="setActive(c, !c.active)">{{ c.active ? 'Deactivate crew…' : 'Reactivate crew' }}</button>
            <button type="button" role="menuitem" class="danger" title="Only a crew that was never booked can be deleted" @click="remove(c)">Delete crew…</button>
          </MoreMenu>
        </header>
        <ul>
          <li v-for="m in c.members" :key="m.clientId">
            <span>{{ m.name }}</span><span v-if="m.isLead" class="tag lead">lead</span>
            <span class="spacer" />
            <MoreMenu :label="`More for ${m.name} on ${c.name}`">
              <button type="button" role="menuitem" @click="setMember(c, m.clientId, !m.isLead)">{{ m.isLead ? 'Remove lead role' : 'Make crew lead' }}</button>
              <button type="button" role="menuitem" class="danger" @click="removeMember(c, m)">Remove from crew…</button>
            </MoreMenu>
          </li>
          <li v-if="!c.members.length" class="muted small">Nobody on this crew yet: its jobs reach no one in the field app.</li>
        </ul>
        <template v-if="canPeople">
          <form v-if="addingTo === c.id" class="add-member" @submit.prevent="addPicked(c)" @keydown.esc="addingTo = null">
            <select v-model="picks[c.id]" v-focus :aria-label="`Person to add to ${c.name}`" required>
              <option value="" disabled>{{ candidates(c).length ? 'Pick a person' : 'No field technicians left to add' }}</option>
              <option v-for="p in candidates(c)" :key="p.id" :value="p.id">{{ p.name }} · {{ roleLabel(p.role) }}</option>
            </select>
            <button type="button" @click="addingTo = null">Cancel</button>
            <button type="submit" :disabled="!picks[c.id]">Add to crew</button>
          </form>
          <p v-else><button type="button" class="link-button small add-person" @click="startAdd(c)">+ Add person</button></p>
        </template>
      </article>
    </div>
    <CrewDialog v-if="editing" :crew="editing.crew" :orgs="orgs" :departments="departments" @cancel="editing = null" @saved="editing = null; emit('changed')" />
    <CalendarLinkDialog v-if="calendarFor" scope="crew" :scope-id="calendarFor.id" :name="calendarFor.name" @close="calendarFor = null" />
  </section>
</template>
