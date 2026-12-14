<script setup lang="ts">
// Import codes from pasted CSV: preview what each row would do, then apply the new and changed ones.
import { computed, ref } from 'vue';
import { api } from '@/shared/api';
import AppDialog from '@/shared/components/AppDialog.vue';
import { ApiError, describeError } from '@/shared/problem';
import type { CodeRow } from './CodesPane.vue';
import { importPlan, parseCsv, type PlanRow } from './csv';

const props = defineProps<{ codes: CodeRow[]; kindLabels: Record<string, string> }>();
const emit = defineEmits<{ cancel: []; applied: [count: number]; partial: [] }>();

const csv = ref('');
const plan = ref<PlanRow[] | null>(null);
const error = ref('');
const busy = ref(false);

const LABEL: Record<PlanRow['action'], [string, string]> = { new: ['new', 'New'], change: ['warn', 'Change'], same: ['', 'No change'], error: ['off', 'Problem'] };
const todo = computed(() => (plan.value ?? []).filter((p) => p.action === 'new' || p.action === 'change'));
const summary = computed(() => {
  const p = plan.value ?? [];
  const n = (a: PlanRow['action']) => p.filter((x) => x.action === a).length;
  return `${n('new')} new, ${n('change')} changed, ${n('same')} unchanged${n('error') ? `, ${n('error')} with problems (skipped)` : ''}.`;
});

function preview() {
  error.value = '';
  const rows = parseCsv(csv.value);
  if (!rows.length) { error.value = 'Paste at least one row.'; plan.value = null; return; }
  plan.value = importPlan(rows, props.codes);
}

async function apply() {
  if (!todo.value.length) return;
  busy.value = true;
  const failed: string[] = [];
  for (const p of todo.value) {
    const existing = props.codes.find((c) => c.code === p.code);
    try {
      await api.put('/usage-codes/{code}', { path: { code: p.code }, body: { ...(p.values as NonNullable<PlanRow['values']>), ...(existing?.externalRef ? { externalRef: existing.externalRef } : {}) } });
    } catch (err) {
      failed.push(`${p.code}: ${err instanceof ApiError && err.status === 409 ? "has entries, so its kind and unit can't change" : describeError(err)}`);
    }
  }
  busy.value = false;
  if (failed.length) {
    plan.value = null;
    error.value = `${todo.value.length - failed.length} applied, ${failed.length} refused: ${failed.join('; ')}`;
    emit('partial');
  } else emit('applied', todo.value.length);
}
</script>

<template>
  <AppDialog id="import-dialog" class="cfg-dialog wide" open title="Import codes from CSV" @close="emit('cancel')">
    <form id="import-form" @submit.prevent>
      <p class="muted small">Paste rows of <code>code,kind,name,unit</code> with an optional fifth column <code>active</code> (yes/no). A header row is fine. Existing codes are updated; nothing changes until you apply.</p>
      <textarea v-model="csv" name="csv" rows="8" spellcheck="false" placeholder="code,kind,name,unit&#10;MAT-DUCT-2IN,material,2&quot; duct,ft&#10;LAB-LOCATOR,labor,Locator,h" @input="plan = null" />
      <div id="import-preview">
        <template v-if="plan">
          <p class="small">{{ summary }}</p>
          <table class="grid">
            <thead><tr><th>Line</th><th>Code</th><th>Name</th><th>Kind</th><th>Unit</th><th>Active</th><th /></tr></thead>
            <tbody>
              <tr v-for="p in plan" :key="p.line">
                <td>{{ p.line }}</td><td class="code">{{ p.code || '—' }}</td><td>{{ p.values?.name ?? '' }}</td>
                <td>{{ p.values ? kindLabels[p.values.kind] ?? p.values.kind : '' }}</td><td>{{ p.values?.unit ?? '' }}</td>
                <td>{{ p.values ? (p.values.active ? 'yes' : 'no') : '' }}</td>
                <td :class="{ bad: p.action === 'error' }"><span class="pill" :class="LABEL[p.action][0]">{{ LABEL[p.action][1] }}</span><div v-if="p.note" class="small">{{ p.note }}</div></td>
              </tr>
            </tbody>
          </table>
        </template>
      </div>
      <p id="import-error" class="error" role="alert">{{ error }}</p>
      <menu class="actions">
        <button type="button" @click="emit('cancel')">Cancel</button>
        <button id="import-preview-btn" type="button" @click="preview">Preview import</button>
        <button id="import-apply" type="button" class="primary" :disabled="!todo.length || busy" @click="apply">{{ !plan ? 'Apply changes' : todo.length ? `Apply ${todo.length} change${todo.length === 1 ? '' : 's'}` : 'Nothing to apply' }}</button>
      </menu>
    </form>
  </AppDialog>
</template>
