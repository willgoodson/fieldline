<script setup lang="ts">
// Action targets: where workflow `send` and `notify` actions deliver (billing, the 811 center, a pager gateway).
// Lists them with the workflows that name each key, and warns about keys workflows use that nobody has set up.
import { computed, reactive, ref, watch } from 'vue';
import { api, type Answer } from '@/shared/api';
import { confirmDialog } from '@/shared/dialogs';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';
import SecretDialog from './SecretDialog.vue';
import { sendTest } from './sendTest';
import TargetDialog from './TargetDialog.vue';
import { publishedWorkflows, targetUsage, usesText, type Use } from './targetUsage';
import { pretty } from './config';
import type { Preset } from './PresetPicker.vue';
import type { Transform } from './TransformFields.vue';

export type Target = Answer<'/action-targets', 'get'>['items'][number];

const props = defineProps<{ active: boolean; refresh: number; canTest: boolean }>();

const targets = ref<Target[]>([]);
const transforms = ref<Transform[]>([]);
const presets = ref<Preset[]>([]);
const usage = ref(new Map<string, Use[]>());
const loaded = ref(false);
const dialog = ref<{ target: Partial<Target> | null } | null>(null);
const secret = ref<{ name: string; key: string; secret: string } | null>(null);
const results = reactive<Record<string, { text: string; cls: string; busy: boolean; payload?: string }>>({});

const missing = computed(() => {
  const known = new Set(targets.value.map((t) => t.key));
  return [...usage.value.keys()].filter((k) => !known.has(k)).sort();
});

async function load() {
  try {
    const [t, tf, wf, ps] = await Promise.all([
      api.get('/action-targets').then((r) => r.data.items),
      api.get('/webhooks/transforms').then((r) => r.data.items).catch(() => []),
      publishedWorkflows(),
      api.get('/webhooks/presets').then((r) => r.data.items).catch(() => []),
    ]);
    targets.value = t;
    transforms.value = tf;
    presets.value = ps;
    usage.value = targetUsage(wf);
    loaded.value = true;
  } catch (err) { toast(describeError(err), 'err'); }
}
watch(() => [props.active, props.refresh], () => { if (props.active) void load(); }, { immediate: true });

const transformName = (t: Target) => (!t.transform && t.url.startsWith('mailto:') ? 'Email with the default message' : t.transform ? (transforms.value.find((x) => x.key === t.transform)?.name ?? t.transform) : 'CloudEvents (no transform)');

async function togglePause(t: Target) {
  try {
    await api.put('/action-targets/{key}', { path: { key: t.key }, body: { name: t.name, url: t.url, active: !t.active } });
    toast(t.active ? `${t.name} paused: sends wait until it is resumed` : `${t.name} resumed`);
    await load();
  } catch (err) { toast(describeError(err), 'err'); }
}

async function test(t: Target) {
  results[t.key] = { text: 'Sending a test event…', cls: '', busy: true };
  try {
    const out = await sendTest(t.subscriptionId, t.url);
    results[t.key] = { text: out.text, cls: out.ok ? 'ok' : 'bad', busy: false, payload: out.payload };
  } catch (err) {
    results[t.key] = { text: describeError(err), cls: 'bad', busy: false };
  }
}

async function remove(t: Target) {
  const n = usage.value.get(t.key)?.length ?? 0;
  const warn = n ? ` ${n === 1 ? 'A published workflow names it' : `${n} workflow steps name it`}, so those sends will go nowhere.` : '';
  if (!await confirmDialog({ title: `Delete the target "${t.name}" (${t.key}) and its delivery history?`, message: warn.trim() || undefined, okLabel: 'Delete target', danger: true })) return;
  try {
    await api.delete('/action-targets/{key}', { path: { key: t.key } });
    toast(`${t.name} deleted`);
    await load();
  } catch (err) { toast(describeError(err), 'err'); }
}

/** What the new target does now: deliver for the workflows naming it, or how to start using it. */
function secretIntro(key: string): string {
  const uses = usage.value.get(key)?.length ?? 0;
  const now = uses
    ? `${uses === 1 ? 'A published workflow names' : `${uses} published workflow steps name`} "${key}", so ${uses === 1 ? 'its sends' : 'their sends'} now deliver here.`
    : `No published workflow names "${key}" yet. To use it, open a workflow under Workflows, add a "Send to…" or "Notify people" action with the target "${key}", and publish it.`;
  return `${now} The receiver verifies each delivery with this secret (Standard Webhooks).`;
}

function saved(out: Answer<'/action-targets/{key}', 'put'>) {
  dialog.value = null;
  if (out.secret && !out.target.url.startsWith('mailto:')) secret.value = { name: out.target.name, key: out.target.key, secret: out.secret };
  void load();
}
</script>

<template>
  <section data-panel="targets">
    <div id="targets">
      <div class="block-head">
        <p class="muted small">Workflows name a target by key in their "Send to…" and "Notify people" actions; set up here where each key delivers. Deliveries are signed and retried like webhooks.</p>
        <button type="button" class="primary" @click="dialog = { target: null }">Add target…</button>
      </div>
      <div v-if="missing.length" class="warn-block" role="alert">
        <strong>{{ missing.length === 1 ? 'One target key is' : `${missing.length} target keys are` }} used by workflows but not set up.</strong>
        <p class="small">Until a target exists, those sends are recorded in the job's history and go nowhere.</p>
        <ul>
          <li v-for="k in missing" :key="k">
            <code>{{ k }}</code> — {{ usesText(usage.get(k) ?? []).join(' · ') }}
            <button type="button" class="small primary" @click="dialog = { target: { key: k } }">Set up target…</button>
          </li>
        </ul>
      </div>
      <div v-if="targets.length" class="table-wrap">
      <table class="grid targets stack-table">
        <thead><tr><th>Target</th><th>Delivers to</th><th>Named by</th><th><span class="visually-hidden">Actions</span></th></tr></thead>
        <tbody>
          <tr v-for="t in targets" :key="t.key">
            <td><strong>{{ t.name }}</strong><div><code>{{ t.key }}</code></div><span v-if="!t.active" class="pill off">paused</span></td>
            <td data-label="Delivers to">
              <code class="url">{{ t.url }}</code>
              <div class="muted small">{{ transformName(t) }}</div>
              <div class="small test-result" :class="results[t.key]?.cls" role="status">{{ results[t.key]?.text }}</div>
              <details v-if="results[t.key]?.payload" class="small"><summary>What was sent</summary><pre class="json">{{ pretty(results[t.key]?.payload ?? '') }}</pre></details>
            </td>
            <td class="small" data-label="Named by">
              <ul v-if="usage.get(t.key)?.length" class="uses"><li v-for="u in usesText(usage.get(t.key) ?? [])" :key="u">{{ u }}</li></ul>
              <span v-else class="muted">No published workflow names this key</span>
            </td>
            <td class="row-actions">
              <button type="button" class="small" :aria-label="`Edit target ${t.name}`" @click="dialog = { target: t }">Edit target…</button>
              <button type="button" class="small" :aria-label="`${t.active ? 'Pause' : 'Resume'} target ${t.name}`" @click="togglePause(t)">{{ t.active ? 'Pause target' : 'Resume target' }}</button>
              <button v-if="canTest" type="button" class="small" :aria-label="`Send a test event to ${t.name}`" :disabled="results[t.key]?.busy" @click="test(t)">Send test event</button>
              <button type="button" class="small danger" :aria-label="`Delete target ${t.name}`" @click="remove(t)">Delete target…</button>
            </td>
          </tr>
        </tbody>
      </table>
      </div>
      <p v-else-if="loaded" class="empty">No targets yet. Add one, or set up a key a workflow already uses.</p>
    </div>
    <TargetDialog v-if="dialog" :target="dialog.target" :transforms="transforms" :presets="presets" :taken="targets.map((x) => x.key)" @cancel="dialog = null" @saved="saved" />
    <SecretDialog
      v-if="secret" :title="`${secret.name} is set up`"
      :intro="secretIntro(secret.key)"
      :items="[{ label: 'Signing secret', value: secret.secret, copyLabel: 'Copy secret' }]" @done="secret = null"
    />
  </section>
</template>
