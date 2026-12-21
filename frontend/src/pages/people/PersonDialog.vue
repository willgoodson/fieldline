<script setup lang="ts">
// Add or edit a person (an API client with a role, company, departments and permissions).
import { computed, reactive, ref, watch } from 'vue';
import { api, type Body } from '@/shared/api';
import AppDialog from '@/shared/components/AppDialog.vue';
import { describeError } from '@/shared/problem';
import type { Department, Org, Person } from './SetupMain.vue';
import { ROLES } from './roles';

const props = defineProps<{ person: Person | null; orgs: Org[]; departments: Department[]; scopes: string[] }>();
const emit = defineEmits<{
  cancel: [];
  saved: [name: string, created: { client: { id: string; name: string }; secret: string } | null];
}>();

type Role = Body<'/clients', 'post'>['role'];
const p = props.person;
const internal = props.orgs.find((o) => o.kind === 'internal');
const form = reactive({
  name: p?.name ?? '',
  role: (p?.role ?? 'technician') as Role,
  orgId: p ? (p.orgId ?? '') : (internal?.id ?? ''),
  departments: new Set<string>(p?.departments ?? []),
  scopes: new Set<string>(p?.scopes ?? ROLES[p?.role ?? 'technician']?.scopes ?? props.scopes),
});
const error = ref('');
const nameErr = ref('');
/** The optional department limit starts open only if it is already in use. */
const deptsOpen = form.departments.size > 0;

// The form asks two plain questions, who they work for and what they do, and picks the role from the answers:
// field work for a contractor company is the "contractor" role (they only see their company's jobs).
const contractorCo = computed(() => props.orgs.find((o) => o.id === form.orgId)?.kind === 'contractor');
type Work = 'field' | 'dispatcher' | 'department_lead' | 'admin' | 'read_only' | 'service';
const WORK: { key: Work; label: string; help: string }[] = [
  { key: 'field', label: 'Field work', help: 'Uses the field app on a phone: sees the jobs booked to their crew, moves them along, adds photos, notes, time and materials. Add them to a crew under Crews.' },
  { key: 'dispatcher', label: 'Dispatcher', help: 'Plans the week and books crews on jobs on the Dispatch board.' },
  { key: 'department_lead', label: 'Department lead', help: 'Like a dispatcher, but only for the jobs of their own departments.' },
  { key: 'admin', label: 'Admin', help: 'Everything, including workflows, people and settings.' },
  { key: 'read_only', label: 'View only', help: 'Can look at jobs and reports but change nothing.' },
  { key: 'service', label: 'Another system (API)', help: 'Not a person: billing, the 811 bridge or another system calling the API with a client ID and secret.' },
];
const workOf = (role: string): Work => (role === 'technician' || role === 'contractor' ? 'field' : (role as Work));
const work = ref<Work>(workOf(form.role));
const workChoices = computed(() => (contractorCo.value ? WORK.filter((w) => w.key === 'field') : WORK));
const workHelp = computed(() => WORK.find((w) => w.key === work.value)?.help ?? '');
watch(contractorCo, (c) => { if (c) work.value = 'field'; });
watch([work, contractorCo], () => {
  form.role = (work.value === 'field' ? (contractorCo.value ? 'contractor' : 'technician') : work.value) as Role;
}, { immediate: true });
// Departments: required to scope a lead; optional for in-house field staff (limits which steps they may do).
const showDepartments = computed(() => work.value === 'department_lead' || (work.value === 'field' && !contractorCo.value));
const deptHelp = computed(() => (work.value === 'department_lead'
  ? 'The departments they run. They see and book only these departments\' jobs.'
  : 'Optional. If ticked, they can only do the workflow steps of these departments. Leave empty for crews that do any job.'));

function toggle(set: Set<string>, value: string, on: boolean) {
  if (on) set.add(value); else set.delete(value);
}

// The role sets the permissions it normally has; they can be changed after.
watch(() => form.role, (role, old) => { if (old !== undefined) form.scopes = new Set(ROLES[role]?.scopes ?? props.scopes); });

async function save() {
  error.value = '';
  // A missing name gets an inline message, not the browser's bubble.
  nameErr.value = form.name.trim() ? '' : 'Enter a name.';
  if (nameErr.value) { document.querySelector<HTMLElement>('#person-form [name=name]')?.focus(); return; }
  const body = {
    name: form.name.trim(),
    role: form.role,
    orgId: form.orgId || null,
    departments: showDepartments.value ? [...form.departments] : [],
    scopes: [...form.scopes],
  };
  if (body.role === 'department_lead' && !body.departments.length) { error.value = 'Pick the departments this lead runs.'; return; }
  try {
    if (p) {
      await api.patch('/clients/{id}', { path: { id: p.id }, body });
      emit('saved', body.name, null);
    } else {
      const { data } = await api.post('/clients', { body });
      emit('saved', body.name, data);
    }
  } catch (err) {
    error.value = describeError(err);
  }
}
</script>

<template>
  <AppDialog id="person-dialog" class="setup-dialog" open :title="p ? `Edit ${p.name}` : 'Add person'" @close="emit('cancel')">
    <form id="person-form" novalidate @submit.prevent="save">
      <label>Name
        <input v-model="form.name" name="name" required :aria-invalid="!!nameErr" :aria-describedby="nameErr ? 'p-name-err' : undefined" @input="nameErr = ''">
        <span v-if="nameErr" id="p-name-err" class="field-error" aria-hidden="true">{{ nameErr }}</span>
      </label>
      <label>Works for
        <select v-model="form.orgId" name="orgId" required>
          <option v-for="o in orgs" :key="o.id" :value="o.id">{{ o.name }}{{ o.kind === 'contractor' ? ' (contractor)' : '' }}</option>
        </select>
      </label>
      <p v-if="contractorCo" class="muted small">People from a contractor company do field work and see only the jobs given to their company.</p>
      <label>What they do
        <select v-model="work" name="work"><option v-for="w in workChoices" :key="w.key" :value="w.key">{{ w.label }}</option></select>
      </label>
      <p id="role-help" class="muted small">{{ workHelp }}</p>
      <fieldset v-if="showDepartments && work === 'department_lead'">
        <legend>Departments</legend>
        <p class="muted small">{{ deptHelp }}</p>
        <div id="person-depts" class="checks">
          <label v-for="d in departments" :key="d.key"><input type="checkbox" :value="d.key" :checked="form.departments.has(d.key)" @change="toggle(form.departments, d.key, ($event.target as HTMLInputElement).checked)">{{ d.name }}</label>
        </div>
      </fieldset>
      <details v-else-if="showDepartments" id="depts-box" :open="deptsOpen">
        <summary>Limit to departments (optional){{ form.departments.size ? ` · ${form.departments.size} ticked` : '' }}</summary>
        <p class="muted small">{{ deptHelp }}</p>
        <div id="person-depts" class="checks">
          <label v-for="d in departments" :key="d.key"><input type="checkbox" :value="d.key" :checked="form.departments.has(d.key)" @change="toggle(form.departments, d.key, ($event.target as HTMLInputElement).checked)">{{ d.name }}</label>
        </div>
      </details>
      <details id="scopes-box">
        <summary>Permissions (advanced)</summary>
        <div id="person-scopes" class="checks">
          <label v-for="s in scopes" :key="s" :title="s"><input type="checkbox" :value="s" :checked="form.scopes.has(s)" @change="toggle(form.scopes, s, ($event.target as HTMLInputElement).checked)">{{ s }}</label>
        </div>
      </details>
      <p id="person-error" class="error" role="alert">{{ error }}</p>
      <menu>
        <button type="button" @click="emit('cancel')">Cancel</button>
        <button type="submit" class="primary">{{ p ? 'Save changes' : 'Add person' }}</button>
      </menu>
    </form>
  </AppDialog>
</template>
