<script setup lang="ts">
// The mapping of one integration: its settings and, per message type, what each message does. Edits a draft; the
// parent saves it and shows the server's problems, which appear next to the fields they are about.
import { computed, nextTick, ref, watch } from 'vue';
import ExprField from './ExprField.vue';
import MessageTypeEditor from './MessageTypeEditor.vue';
import { toMapping, type MappingConfig, type MessageCfg, type OpSpec } from './mapping';

defineProps<{ ops: OpSpec[]; fieldTypes: string[] }>();
const draft = defineModel<MappingConfig>({ required: true });

// Settings are edited as text: JSON when it parses as an object, list, number or true/false, otherwise plain text.
const asText = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v));
function fromText(s: string): unknown {
  const t = s.trim();
  if (/^[[{]|^-?\d|^(true|false|null)$/.test(t)) {
    try { return JSON.parse(t); } catch { /* plain text */ }
  }
  return s;
}
const settingRows = ref<{ name: string; value: string }[]>([]);
watch(() => draft.value.settings, (s) => {
  const rows = Object.entries(s ?? {}).map(([name, v]) => ({ name, value: asText(v) }));
  if (JSON.stringify(rows) !== JSON.stringify(settingRows.value.filter((r) => r.name))) settingRows.value = rows;
}, { immediate: true, deep: true });
function syncSettings() {
  draft.value.settings = Object.fromEntries(settingRows.value.filter((r) => r.name.trim()).map((r) => [r.name.trim(), fromText(r.value)]));
}
const badSetting = (r: { value: string }) => /^\s*[[{]/.test(r.value) && typeof fromText(r.value) === 'string';

const justAdded = ref(-1);
const root = ref<HTMLElement | null>(null);
/** Brings a message type that was just added into view and puts the cursor in its type box. */
async function reveal(i: number) {
  justAdded.value = i;
  await nextTick();
  const el = root.value?.querySelectorAll<HTMLDetailsElement>('.msg-type')[i];
  if (!el) return;
  el.open = true;
  const input = el.querySelector<HTMLInputElement>('.msg-type-body input');
  input?.focus();
  el.scrollIntoView({ block: 'start' });
}
function addType() {
  draft.value.messages.push({ type: '', description: '', fields: [], let: [], steps: [], result: {} });
  void reveal(draft.value.messages.length - 1);
}
function duplicate(i: number) {
  const copy = JSON.parse(JSON.stringify(draft.value.messages[i]!)) as MessageCfg;
  copy.type = `${copy.type}.copy`;
  draft.value.messages.splice(i + 1, 0, copy);
  void reveal(i + 1);
}

// The envelope is left out of the config until one of its paths is set.
function setEnvelope(key: 'type' | 'data', v: string) {
  const next = { ...draft.value.envelope, [key]: v || undefined };
  draft.value.envelope = next.type || next.data ? next : undefined;
}
const envType = computed({ get: () => draft.value.envelope?.type ?? '', set: (v: string) => setEnvelope('type', v) });
const envData = computed({ get: () => draft.value.envelope?.data ?? '', set: (v: string) => setEnvelope('data', v) });

const jsonText = ref('');
const jsonError = ref('');
function openJson(e: Event) {
  if ((e.target as HTMLDetailsElement).open) { jsonText.value = JSON.stringify(draft.value, null, 2); jsonError.value = ''; }
}
function applyJson() {
  try {
    const v = JSON.parse(jsonText.value);
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('it must be an object');
    draft.value = toMapping(v);
    jsonError.value = '';
  } catch (err) {
    jsonError.value = `Not used: ${(err as Error).message}`;
  }
}
</script>

<template>
  <div ref="root" class="mapping">
    <section class="card-block">
      <h3>Settings</h3>
      <p class="muted small">Named values the steps read as <code>settings.name</code>, such as which job type each order type creates. Text, a number, or JSON such as <code>{"install": "drop_install"}</code>.</p>
      <div v-for="(r, i) in settingRows" :key="i" class="expr-row">
        <input v-model="r.name" class="expr-name" type="text" spellcheck="false" placeholder="name" :aria-label="`Name of setting ${i + 1}`" @change="syncSettings">
        <input v-model="r.value" class="expr" type="text" spellcheck="false" :aria-label="`Value of ${r.name || `setting ${i + 1}`}`" @change="syncSettings">
        <button type="button" class="small" :aria-label="`Remove setting ${r.name || i + 1}`" @click="settingRows.splice(i, 1); syncSettings()">Remove</button>
        <span v-if="badSetting(r)" class="error small expr-row-error">This looks like JSON but does not parse, so it is kept as text.</span>
      </div>
      <button type="button" class="small" @click="settingRows.push({ name: '', value: '' })">Add setting</button>
    </section>

    <section class="card-block">
      <h3>Message types</h3>
      <p class="muted small">Each message the sender posts has a <code>type</code>. A type that is not listed here is logged as ignored.</p>
      <p v-if="!draft.messages.length" class="empty">No message types yet. Add one for each kind of message the sender posts.</p>
      <MessageTypeEditor
        v-for="(m, i) in draft.messages" :key="i" v-model="draft.messages[i]!" :path="`/messages/${i}`" :ops="ops" :field-types="fieldTypes"
        :open="justAdded === i" @remove="draft.messages.splice(i, 1)" @duplicate="duplicate(i)"
      />
      <button type="button" @click="addType">Add message type</button>
    </section>

    <details class="card-block advanced">
      <summary>Advanced: message envelope</summary>
      <p class="muted small">Where the type and the data are in a message. Most senders post <code>{"type": "...", "data": {...}}</code>; leave these empty for that.</p>
      <div class="form-row">
        <ExprField v-model="envType" label="Message type is at" path="/envelope/type" placeholder="message.event" />
        <ExprField v-model="envData" label="Message data is at" path="/envelope/data" placeholder="message.payload" />
      </div>
    </details>

    <details class="card-block advanced" @toggle="openJson">
      <summary>Edit as JSON</summary>
      <p class="muted small">The whole mapping as stored. Changes here replace the form above when you use them.</p>
      <textarea v-model="jsonText" class="json-edit" rows="16" spellcheck="false" aria-label="Mapping as JSON" />
      <p v-if="jsonError" class="error small" role="alert">{{ jsonError }}</p>
      <button type="button" class="small" @click="applyJson">Use this JSON</button>
    </details>

    <details class="card-block advanced">
      <summary>How to write values</summary>
      <ul class="help-list small">
        <li><code>data.orderId</code> reads the message's data; <code>message.type</code> the whole message; <code>settings.system</code> a setting; <code>job.number</code> the job a step found.</li>
        <li>Fixed text goes in quotes: <code>"drop_install"</code>. Join text with <code>+</code>: <code>"Order " + data.orderId</code>.</li>
        <li>A fallback for a missing value: <code>data.reason ?? "no reason given"</code>. A missing object is safe with <code>?.</code>: <code>data.address?.line1</code>.</li>
        <li>Choose: <code>data.urgent == true ? "high" : "normal"</code>. Look up: <code>settings.jobTypes[data.orderType]</code>.</li>
        <li>Objects and lists: <code>{status: data.status, dueAt: data.dueAt}</code>, <code>["a", "b"]</code>.</li>
        <li>Functions: <code>len</code>, <code>join</code>, <code>upper</code>, <code>lower</code>, <code>trim</code>, <code>string</code>, <code>map(list, #.name)</code>, <code>filter(list, #.status == "open")</code>, <code>remap(data, {"tier": "service_tier"})</code>.</li>
        <li>A value that comes out empty (<code>nil</code>) is left out. Test a message to see every value.</li>
      </ul>
    </details>
  </div>
</template>
