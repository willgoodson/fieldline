<script setup lang="ts">
import { reactive, ref } from 'vue';
import { api } from '@/shared/api';
import AppDialog from '@/shared/components/AppDialog.vue';
import { ApiError, describeError } from '@/shared/problem';
import type { CodeRow } from './CodesPane.vue';
import type { Kind } from './csv';

const props = defineProps<{ code: CodeRow | null; codes: CodeRow[] }>();
const emit = defineEmits<{ cancel: []; saved: [message: string] }>();

const c = props.code;
const v = reactive({ code: c?.code ?? '', name: c?.name ?? '', kind: (c?.kind ?? 'labor') as Kind, unit: c?.unit ?? '' });
const error = ref('');

/** PUT replaces every field, so the code's other values (and its ERP reference) are sent back unchanged. */
async function save() {
  error.value = '';
  const code = v.code.trim();
  if (!c && props.codes.some((x) => x.code === code)) { error.value = `${code} already exists. Edit it instead.`; return; }
  const values = { kind: v.kind, name: v.name.trim(), unit: v.unit.trim() };
  try {
    await api.put('/usage-codes/{code}', {
      path: { code },
      body: c ? { ...values, active: c.active, ...(c.externalRef ? { externalRef: c.externalRef } : {}) } : { ...values, active: true },
    });
    emit('saved', c ? `${code} saved` : `${code} added`);
  } catch (err) {
    // 409 code_in_use: the API refuses a kind or unit change once entries use the code.
    error.value = err instanceof ApiError && (err.code === 'code_in_use' || err.status === 409)
      ? `${code} already has time & material entries, so its kind and unit can't change. Add a new code instead and deactivate this one.`
      : describeError(err);
  }
}
</script>

<template>
  <AppDialog id="code-dialog" class="cfg-dialog" open :title="c ? `Edit ${c.code}` : 'Add code'" @close="emit('cancel')">
    <form id="code-form" @submit.prevent="save">
      <label>Code <input v-model="v.code" name="code" required pattern="^[A-Z0-9][A-Z0-9_.\-]{0,63}$" spellcheck="false" placeholder="MAT-DROP" :readonly="!!c" @input="v.code = v.code.toUpperCase()"></label>
      <p id="code-hint" class="muted small">{{ c ? "The code itself can't change. Kind and unit can only change while no entry uses the code." : "Capital letters, digits, dot, dash and underscore. It can't change later." }}</p>
      <label>Name <input v-model="v.name" name="name" required placeholder="Drop cable"></label>
      <div class="form-row">
        <label>Kind
          <select v-model="v.kind" name="kind"><option value="labor">Labor</option><option value="equipment">Equipment</option><option value="material">Material</option><option value="unit">Unit work</option></select>
        </label>
        <label>Unit <input v-model="v.unit" name="unit" required maxlength="20" placeholder="h, ft, ea"></label>
      </div>
      <p id="code-error" class="error" role="alert">{{ error }}</p>
      <menu class="actions">
        <button type="button" @click="emit('cancel')">Cancel</button>
        <button id="code-save" type="submit" class="primary">{{ c ? 'Save changes' : 'Add code' }}</button>
      </menu>
    </form>
  </AppDialog>
</template>
