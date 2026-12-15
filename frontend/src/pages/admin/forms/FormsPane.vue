<script setup lang="ts">
// Forms tab: the list of form templates; editing a form swaps the list for the editor.
import { onMounted, ref, watch } from 'vue';
import { api, type Answer } from '@/shared/api';
import MoreMenu from '@/shared/components/MoreMenu.vue';
import { confirmDialog } from '@/shared/dialogs';
import { fmtDateTime } from '@/shared/format';
import { describeError } from '@/shared/problem';
import type { JobType } from '@/shared/reference';
import { toast } from '@/shared/toast';
import FormEditor from './FormEditor.vue';

export type FormRow = Answer<'/form-templates', 'get'>['items'][number];

const props = defineProps<{ jobTypes: JobType[] }>();
const emit = defineEmits<{ editing: [on: boolean]; changed: [] }>();

const forms = ref<FormRow[]>([]);
const showRetired = ref(false);
/** null: the list; {} : a new form; a row: a new version of it */
const editing = ref<FormRow | Record<string, never> | null>(null);

const jtName = (k: string) => props.jobTypes.find((t) => t.key === k)?.name ?? k;
const count = (f: FormRow) => Object.keys((f.schema as { properties?: object }).properties ?? {}).length;

async function load() {
  try {
    forms.value = (await api.get('/form-templates', { query: showRetired.value ? { includeRetired: true } : {} })).data.items;
  } catch (err) { toast(describeError(err), 'err'); }
}
onMounted(load);
watch(showRetired, load);
watch(editing, (e) => emit('editing', e !== null));

async function setActive(f: FormRow, active: boolean) {
  if (!active && !await confirmDialog({
    title: `Retire “${f.name}”?`,
    message: 'Crews can no longer submit it, and workflows that require it can’t move on until it is re-enabled. Past submissions stay.',
    okLabel: 'Retire form', danger: true,
  })) return;
  try {
    await api.patch('/form-templates/{key}', { path: { key: f.key }, body: { active } });
    toast(active ? `${f.name} re-enabled` : `${f.name} retired`);
    if (!active) showRetired.value = true;
    await load();
    emit('changed');
  } catch (err) { toast(describeError(err), 'err'); }
}

async function published(name: string, version: number) {
  toast(`${name} v${version} published`);
  editing.value = null;
  await load();
  emit('changed');
}
</script>

<template>
  <FormEditor v-if="editing" :form="editing.key ? (editing as FormRow) : null" :forms="forms" :job-types="jobTypes" @cancel="editing = null" @published="published" />
  <div v-else id="forms-list-view">
    <div class="page-head">
      <div>
        <h2>Forms</h2>
        <p class="muted small">Checklists and test results crews fill in on a job. Each change publishes a new version; past submissions keep the version they were made with.</p>
      </div>
      <div class="btn-row">
        <label class="inline small"><input id="forms-show-retired" v-model="showRetired" type="checkbox"> Show retired forms</label>
        <button id="new-form" type="button" class="primary" @click="editing = {}">Create form</button>
      </div>
    </div>
    <div class="table-wrap"><table class="grid">
      <thead><tr><th>Form</th><th>Version</th><th>Used on</th><th><span class="visually-hidden">Status</span></th><th /></tr></thead>
      <tbody id="forms-table">
        <tr v-for="f in forms" :key="f.key">
          <td><strong>{{ f.name }}</strong><div class="muted small">{{ [f.key, f.description].filter(Boolean).join(' · ') }}</div><div class="muted small">{{ count(f) }} field{{ count(f) === 1 ? '' : 's' }}</div></td>
          <td>v{{ f.version }}<div class="muted small">{{ fmtDateTime(f.createdAt) }}</div></td>
          <td class="small">{{ f.jobTypes.length ? f.jobTypes.map(jtName).join(', ') : 'Every job type' }}</td>
          <td><span v-if="!f.active" class="pill off">Retired</span></td>
          <td class="row-actions">
            <button type="button" class="small" :aria-label="`Edit ${f.name} (creates a new version)`" @click="editing = f">Edit…</button>
            <MoreMenu :label="`More for ${f.name}`">
              <button type="button" role="menuitem" :class="{ danger: f.active }" @click="setActive(f, !f.active)">{{ f.active ? 'Retire form…' : 'Re-enable form' }}</button>
            </MoreMenu>
          </td>
        </tr>
        <tr v-if="!forms.length"><td colspan="5" class="empty">No forms yet. Add one with Create form.</td></tr>
      </tbody>
    </table></div>
  </div>
</template>
