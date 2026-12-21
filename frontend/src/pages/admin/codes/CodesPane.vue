<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { api, type Answer } from '@/shared/api';
import MoreMenu from '@/shared/components/MoreMenu.vue';
import { confirmDialog } from '@/shared/dialogs';
import { fmtDateTime } from '@/shared/format';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';
import CodeDialog from './CodeDialog.vue';
import ImportDialog from './ImportDialog.vue';

export type CodeRow = Answer<'/usage-codes', 'get'>['items'][number];
const KIND: Record<string, string> = { labor: 'Labor', equipment: 'Equipment', material: 'Material', unit: 'Unit work' };

const codes = ref<CodeRow[]>([]);
const q = ref('');
const kind = ref('');
const status = ref('true');
const dialog = ref<{ code: CodeRow | null } | null>(null);
const importing = ref(false);

const shown = computed(() => {
  const s = q.value.trim().toLowerCase();
  return codes.value.filter((c) => (!s || c.code.toLowerCase().includes(s) || c.name.toLowerCase().includes(s))
    && (!kind.value || c.kind === kind.value) && (status.value === '' || String(c.active) === status.value));
});

async function load() {
  try { codes.value = (await api.get('/usage-codes')).data.items; } catch (err) { toast(describeError(err), 'err'); }
}
onMounted(load);

async function setActive(c: CodeRow, active: boolean) {
  if (!active && !await confirmDialog({ title: `Deactivate ${c.code} (${c.name})?`, message: 'Crews can no longer record new entries against it. Existing entries stay.', okLabel: 'Deactivate code', danger: true })) return;
  try {
    await api.put('/usage-codes/{code}', { path: { code: c.code }, body: { kind: c.kind as 'labor', name: c.name, unit: c.unit, active, ...(c.externalRef ? { externalRef: c.externalRef } : {}) } });
    toast(`${c.code} ${active ? 'activated' : 'deactivated'}`);
    await load();
  } catch (err) { toast(describeError(err), 'err'); }
}

async function remove(c: CodeRow) {
  if (!await confirmDialog({
    title: `Delete ${c.code} (${c.name})?`,
    message: 'Only a code nobody has recorded anything against can be deleted; otherwise deactivate it. This can\'t be undone.',
    okLabel: 'Delete code', danger: true,
  })) return;
  try {
    await api.delete('/usage-codes/{code}', { path: { code: c.code } });
    toast(`${c.code} deleted`);
    await load();
  } catch (err) { toast(describeError(err), 'err'); }
}

async function saved(message: string) { dialog.value = null; toast(message); await load(); }
async function applied(n: number) { importing.value = false; toast(`Imported ${n} code${n === 1 ? '' : 's'}`); await load(); }
</script>

<template>
  <div>
    <div class="page-head">
      <div>
        <h2>Time &amp; material codes</h2>
        <p class="muted small">The billable codes crews record labor, equipment, materials and unit work against. Usually a copy of the ERP catalog. A code's kind and unit can't change once entries use it.</p>
      </div>
      <div class="btn-row">
        <button id="import-codes" type="button" @click="importing = true">Import codes…</button>
        <button id="add-code" type="button" class="primary" @click="dialog = { code: null }">Add code…</button>
      </div>
    </div>
    <div class="toolbar">
      <input id="codes-search" v-model="q" type="search" placeholder="Search code or name" aria-label="Search codes">
      <select id="codes-kind" v-model="kind" aria-label="Kind">
        <option value="">All kinds</option><option value="labor">Labor</option><option value="equipment">Equipment</option><option value="material">Material</option><option value="unit">Unit work</option>
      </select>
      <select id="codes-status" v-model="status" aria-label="Status">
        <option value="">Active and inactive</option><option value="true">Active only</option><option value="false">Inactive only</option>
      </select>
      <span id="codes-count" class="muted small">{{ shown.length }} of {{ codes.length }} codes</span>
    </div>
    <div class="table-wrap"><table class="grid">
      <thead><tr><th>Code</th><th>Name</th><th>Kind</th><th>Unit</th><th>Last change</th><th /></tr></thead>
      <tbody id="codes-table">
        <tr v-for="c in shown" :key="c.code">
          <td class="code">{{ c.code }}</td>
          <td>{{ c.name }}<div v-if="c.externalRef" class="muted small">ERP {{ Object.values(c.externalRef).join(' · ') }}</div></td>
          <td>{{ KIND[c.kind] ?? c.kind }}</td>
          <td>{{ c.unit }}</td>
          <td><span v-if="!c.active" class="pill off">Inactive</span><div class="muted small">Changed {{ fmtDateTime(c.updatedAt) }}</div></td>
          <td class="row-actions">
            <button type="button" class="small" :aria-label="`Edit ${c.code}`" @click="dialog = { code: c }">Edit…</button>
            <MoreMenu :label="`More for ${c.code}`">
              <button type="button" role="menuitem" :class="{ danger: c.active }" @click="setActive(c, !c.active)">{{ c.active ? 'Deactivate code…' : 'Activate code' }}</button>
              <button type="button" role="menuitem" class="danger" title="Only a code nothing has used can be deleted" @click="remove(c)">Delete code…</button>
            </MoreMenu>
          </td>
        </tr>
        <tr v-if="!shown.length"><td colspan="6" class="empty">{{ codes.length ? 'No code matches.' : 'No codes yet. Add one or import the ERP catalog.' }}</td></tr>
      </tbody>
    </table></div>
    <CodeDialog v-if="dialog" :code="dialog.code" :codes="codes" @cancel="dialog = null" @saved="saved" />
    <ImportDialog v-if="importing" :codes="codes" :kind-labels="KIND" @cancel="importing = false" @applied="applied" @partial="load" />
  </div>
</template>
