<script setup lang="ts">
// Add or rename a department or a company.
import { nextTick, reactive, ref } from 'vue';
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
const nameErr = ref('');
const keyErr = ref('');
const advanced = ref(false);
const keyRe = isOrg ? /^[a-z][a-z0-9_-]*$/ : /^[a-z][a-z0-9_]*$/;
let keyEdited = false;
const markKey = () => { keyEdited = true; };
const onName = () => { if (!props.item && !keyEdited) form.key = keyFrom(form.name, isOrg); };

async function save() {
  error.value = '';
  const name = form.name.trim();
  const key = form.key.trim();
  const item = props.item;
  // Required fields get an inline message, not the browser's bubble. A bad key opens Advanced, where the field is.
  nameErr.value = name ? '' : 'Enter a name.';
  keyErr.value = item || !name || keyRe.test(key) ? '' : 'Start with a letter; use lower-case letters, numbers and underscores.';
  if (keyErr.value) advanced.value = true;
  if (nameErr.value || keyErr.value) { await nextTick(); document.querySelector<HTMLElement>('#simple-form [aria-invalid="true"]')?.focus(); return; }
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
    <form id="simple-form" novalidate @submit.prevent="save">
      <label>Name
        <input v-model="form.name" name="name" required :aria-invalid="!!nameErr" :aria-describedby="nameErr ? 'name-err' : undefined" @input="onName(); nameErr = ''">
        <span v-if="nameErr" id="name-err" class="field-error" aria-hidden="true">{{ nameErr }}</span>
      </label>
      <label v-if="!item && isOrg" id="simple-kind-label">Kind
        <select v-model="form.kind" name="kind"><option value="contractor">Contractor</option><option value="internal">Internal (your own company)</option></select>
      </label>
      <details v-if="!item" id="simple-key-label" :open="advanced" @toggle="advanced = ($event.target as HTMLDetailsElement).open">
        <summary class="small">Advanced</summary>
        <label>Key
          <input v-model="form.key" name="key" required :aria-invalid="!!keyErr" :aria-describedby="keyErr ? 'key-err' : undefined" @input="markKey(); keyErr = ''">
          <span v-if="keyErr" id="key-err" class="field-error" aria-hidden="true">{{ keyErr }}</span>
        </label>
      </details>
      <p id="simple-error" class="error" role="alert">{{ error }}</p>
      <menu>
        <button type="button" @click="emit('cancel')">Cancel</button>
        <button type="submit" class="primary">{{ item ? 'Save changes' : `Add ${isOrg ? 'company' : 'department'}` }}</button>
      </menu>
    </form>
  </AppDialog>
</template>
