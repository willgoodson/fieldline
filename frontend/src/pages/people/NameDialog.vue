<script setup lang="ts">
// Add or rename a department or a company.
import { reactive, ref } from 'vue';
import { api } from '@/shared/api';
import AppDialog from '@/shared/components/AppDialog.vue';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';
import type { Department, Org } from './SetupMain.vue';
import { keyFrom } from './roles';

const props = defineProps<{ kind: 'department' | 'org'; item: Department | Org | null }>();
const emit = defineEmits<{ cancel: []; saved: [] }>();

const isOrg = props.kind === 'org';
const form = reactive({ name: props.item?.name ?? '', key: '', kind: 'contractor' as 'contractor' | 'internal' });
const error = ref('');
let keyEdited = false;
const markKey = () => { keyEdited = true; };
const onName = () => { if (!props.item && !keyEdited) form.key = keyFrom(form.name, isOrg); };

async function save() {
  error.value = '';
  const name = form.name.trim();
  const key = form.key.trim();
  const item = props.item;
  try {
    if (item) {
      if ('id' in item) await api.patch('/orgs/{id}', { path: { id: item.id }, body: { name } });
      else await api.patch('/departments/{key}', { path: { key: item.key }, body: { name } });
    } else if (isOrg) await api.post('/orgs', { body: { key, name, kind: form.kind } });
    else await api.post('/departments', { body: { key, name } });
    toast(`${name} saved`);
    emit('saved');
  } catch (err) {
    error.value = describeError(err);
  }
}
</script>

<template>
  <AppDialog id="simple-dialog" class="setup-dialog sm" open :title="`${item ? 'Rename' : 'Add'} ${isOrg ? 'company' : 'department'}`" @close="emit('cancel')">
    <form id="simple-form" @submit.prevent="save">
      <label>Name <input v-model="form.name" name="name" required @input="onName"></label>
      <label v-if="!item" id="simple-key-label">Key <input v-model="form.key" name="key" required :pattern="isOrg ? '^[a-z][a-z0-9_\\-]*$' : '^[a-z][a-z0-9_]*$'" @input="markKey"></label>
      <label v-if="!item && isOrg" id="simple-kind-label">Kind
        <select v-model="form.kind" name="kind"><option value="contractor">Contractor</option><option value="internal">Internal (your own company)</option></select>
      </label>
      <p id="simple-error" class="error" role="alert">{{ error }}</p>
      <menu>
        <button type="button" @click="emit('cancel')">Cancel</button>
        <button type="submit" class="primary">{{ item ? 'Save changes' : `Add ${isOrg ? 'company' : 'department'}` }}</button>
      </menu>
    </form>
  </AppDialog>
</template>
