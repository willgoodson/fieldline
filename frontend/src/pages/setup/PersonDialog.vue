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
const roleHelp = computed(() => ROLES[form.role]?.help ?? '');

function toggle(set: Set<string>, value: string, on: boolean) {
  if (on) set.add(value); else set.delete(value);
}

// A role sets the permissions it normally has; they can be changed after. A contractor needs a contractor company.
watch(() => form.role, (role) => {
  form.scopes = new Set(ROLES[role]?.scopes ?? props.scopes);
  if (role === 'contractor' && props.orgs.find((o) => o.id === form.orgId)?.kind !== 'contractor') {
    const c = props.orgs.find((o) => o.kind === 'contractor');
    if (c) form.orgId = c.id;
  }
});

async function save() {
  error.value = '';
  const body = {
    name: form.name.trim(),
    role: form.role,
    orgId: form.orgId || null,
    departments: [...form.departments],
    scopes: [...form.scopes],
  };
  if (body.role === 'contractor' && props.orgs.find((o) => o.id === body.orgId)?.kind !== 'contractor') {
    error.value = 'A contractor must belong to a contractor company. Add the company first under Companies.';
    return;
  }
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
    <form id="person-form" @submit.prevent="save">
      <label>Name <input v-model="form.name" name="name" required></label>
      <div class="form-row">
        <label>Role <select v-model="form.role" name="role"><option v-for="(r, k) in ROLES" :key="k" :value="k">{{ r.label }}</option></select></label>
        <label>Company
          <select v-model="form.orgId" name="orgId">
            <option value="">— none —</option>
            <option v-for="o in orgs" :key="o.id" :value="o.id">{{ o.name }}{{ o.kind === 'contractor' ? ' (contractor)' : '' }}</option>
          </select>
        </label>
      </div>
      <p id="role-help" class="muted small">{{ roleHelp }}</p>
      <fieldset>
        <legend>Departments</legend>
        <div id="person-depts" class="checks">
          <label v-for="d in departments" :key="d.key"><input type="checkbox" :value="d.key" :checked="form.departments.has(d.key)" @change="toggle(form.departments, d.key, ($event.target as HTMLInputElement).checked)">{{ d.name }}</label>
        </div>
      </fieldset>
      <details id="scopes-box">
        <summary>Permissions (set from the role; change only if needed)</summary>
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
