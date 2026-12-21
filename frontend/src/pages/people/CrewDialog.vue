<script setup lang="ts">
import { reactive, ref } from 'vue';
import { api } from '@/shared/api';
import AppDialog from '@/shared/components/AppDialog.vue';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';
import type { CrewRow, Department, Org } from './SetupMain.vue';
import { keyFrom } from './roles';

const props = defineProps<{ crew: CrewRow | null; orgs: Org[]; departments: Department[] }>();
const emit = defineEmits<{ cancel: []; saved: [] }>();

const c = props.crew;
const form = reactive({
  name: c?.name ?? '',
  key: c?.key ?? '',
  orgId: c?.orgId ?? props.orgs.find((o) => o.kind === 'internal')?.id ?? '',
  department: c?.department ?? '',
});
const error = ref('');
const nameErr = ref('');
let keyEdited = !!c;
const markKey = () => { keyEdited = true; };
const onName = () => { if (!keyEdited) form.key = keyFrom(form.name, true); };

async function save() {
  error.value = '';
  // A missing name gets an inline message, not the browser's bubble.
  nameErr.value = form.name.trim() ? '' : 'Enter a name.';
  if (nameErr.value) { document.querySelector<HTMLElement>('#crew-form [name=name]')?.focus(); return; }
  const department = form.department || null;
  try {
    if (c) await api.patch('/crews/{id}', { path: { id: c.id }, body: { name: form.name.trim(), department } });
    else await api.post('/crews', { body: { key: form.key.trim(), name: form.name.trim(), orgId: form.orgId, department } });
    toast(c ? 'Crew saved' : 'Crew added: now add people to it');
    emit('saved');
  } catch (err) {
    error.value = describeError(err);
  }
}
</script>

<template>
  <AppDialog id="crew-dialog" class="setup-dialog" open :title="c ? `Edit ${c.name}` : 'Add crew'" @close="emit('cancel')">
    <form id="crew-form" novalidate @submit.prevent="save">
      <label>Name
        <input v-model="form.name" name="name" required placeholder="e.g. Splice crew 3" :aria-invalid="!!nameErr" :aria-describedby="nameErr ? 'c-name-err' : undefined" @input="onName(); nameErr = ''">
        <span v-if="nameErr" id="c-name-err" class="field-error" aria-hidden="true">{{ nameErr }}</span>
      </label>
      <p class="muted small">A crew is a team that gets booked on jobs together. After adding it, add its field people to it.</p>
      <div class="form-row">
        <label>Company (yours or a contractor)
          <select v-model="form.orgId" name="orgId" required :disabled="!!c">
            <option v-for="o in orgs" :key="o.id" :value="o.id">{{ o.name }}</option>
          </select>
        </label>
        <label>Usual department (optional)
          <select v-model="form.department" name="department">
            <option value="">— none —</option>
            <option v-for="d in departments" :key="d.key" :value="d.key">{{ d.name }}</option>
          </select>
        </label>
      </div>
      <details>
        <summary class="small">Advanced</summary>
        <label>Key <input v-model="form.key" name="key" required pattern="^[a-z][a-z0-9_\-]*$" :readonly="!!c" @input="markKey"></label>
      </details>
      <p id="crew-error" class="error" role="alert">{{ error }}</p>
      <menu>
        <button type="button" @click="emit('cancel')">Cancel</button>
        <button type="submit" class="primary">{{ c ? 'Save changes' : 'Add crew' }}</button>
      </menu>
    </form>
  </AppDialog>
</template>
