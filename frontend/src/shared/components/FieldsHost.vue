<script setup lang="ts">
// The dialog behind askFields(): a form of typed fields. Resolves with the values on OK, null on Cancel or Escape.
import { ref, watch } from 'vue';
import { fieldsState } from '../dialogs';
import { collectLoose, collectValues, getPath, rawFrom, type RawValues } from '../fields';
import AppDialog from './AppDialog.vue';
import FieldControl from './FieldControl.vue';

const raws = ref<RawValues>({});
const error = ref('');
const okText = () => fieldsState.options.okLabel ?? 'Save changes';
let base = '';
let dirty = false;
let opening = false;
const loose = () => collectLoose(fieldsState.fields, raws.value);

watch(() => fieldsState.open, (open) => {
  if (!open) return;
  error.value = '';
  raws.value = Object.fromEntries(fieldsState.fields.map((f) => [f.name, rawFrom(f, getPath(fieldsState.options.initial ?? {}, f.name))]));
  base = JSON.stringify(loose());
  dirty = false;
  opening = true; // the reset above is not a change
});

// A form that keeps a draft reports every change (see FieldsOptions.draft).
watch(raws, () => {
  const draft = fieldsState.options.draft;
  if (opening) { opening = false; return; }
  if (!fieldsState.open || !draft) return;
  const values = loose();
  dirty = JSON.stringify(values) !== base;
  draft.onChange(values, dirty);
}, { deep: true, flush: 'post' });

/** Cancel and Escape: a form with unsaved changes and a draft asks first. */
async function tryCancel(): Promise<boolean> {
  const draft = fieldsState.options.draft;
  if (!draft || !dirty) return true;
  return draft.confirmClose();
}
async function cancel() { if (await tryCancel()) finish(null); }

function finish(values: Record<string, unknown> | null) {
  const resolve = fieldsState.resolve;
  fieldsState.resolve = null;
  fieldsState.open = false;
  resolve?.(values);
}

function submit() {
  try {
    finish(collectValues(fieldsState.fields, raws.value));
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  }
}
</script>

<template>
  <AppDialog :open="fieldsState.open" :title="fieldsState.title" :guard="tryCancel" @close="finish(null)">
    <form id="dynamic-form" @submit.prevent="submit">
      <div class="form-fields">
        <p v-if="fieldsState.options.intro" class="muted small">{{ fieldsState.options.intro }}</p>
        <FieldControl v-for="f in fieldsState.fields" :key="f.name" :model-value="raws[f.name]!" :spec="f" @update:model-value="raws[f.name] = $event" />
      </div>
      <p class="error" role="alert">{{ error }}</p>
      <menu>
        <button type="button" @click="cancel">Cancel</button>
        <button type="submit" class="primary">{{ okText() }}</button>
      </menu>
    </form>
  </AppDialog>
</template>

<style scoped>
form { display: grid; gap: 12px; }
.form-fields { display: grid; gap: 10px; }
.form-fields :deep(input), .form-fields :deep(select), .form-fields :deep(textarea) { width: 100%; }
</style>
