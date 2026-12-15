<script setup lang="ts">
// "Test a message": paste a sample, see which steps would run with which values. Nothing is changed or logged.
import { computed, ref, watch } from 'vue';
import { api, type Answer } from '@/shared/api';
import ProblemAlert from '@/shared/components/ProblemAlert.vue';
import { SETTING_LABELS, STATUS_LABELS, type MappingConfig, type MessageCfg } from './mapping';

type DryRun = Answer<'/integrations/{key}/dry-run', 'post'>;

const props = defineProps<{ integKey: string; draft: MappingConfig | null; sample: string; messages: MessageCfg[] }>();
const emit = defineEmits<{ problems: [problems: { path: string; message: string }[]] }>();

const PLACEHOLDER: Record<string, unknown> = { string: 'text', number: 1, boolean: true, object: {}, array: [], any: 'value' };
const types = computed(() => props.messages.map((m) => m.type).filter(Boolean));
const sampleType = ref(types.value[0] ?? '');
watch(types, (t) => { if (!t.includes(sampleType.value)) sampleType.value = t[0] ?? ''; });

/** A message of this type with every expected field filled with a placeholder of its type (a.b → {a: {b: …}}). */
function sampleFor(type: string): string {
  const data: Record<string, unknown> = {};
  for (const f of props.messages.find((m) => m.type === type)?.fields ?? []) {
    if (!f.path) continue;
    const parts = f.path.split('.');
    let at = data;
    parts.slice(0, -1).forEach((p) => { at = (at[p] && typeof at[p] === 'object' ? at[p] : (at[p] = {})) as Record<string, unknown>; });
    at[parts.at(-1)!] = PLACEHOLDER[f.type] ?? 'value';
  }
  return JSON.stringify({ type: type || 'type.of.message', data }, null, 2);
}
// The generated sample follows the mapping (a new expected field appears) until the admin edits it.
let generated = props.sample ? '' : sampleFor(sampleType.value);
const text = ref(props.sample || generated);
watch(() => [props.messages, sampleType.value] as const, () => {
  if (text.value !== generated) return;
  generated = sampleFor(sampleType.value);
  text.value = generated;
}, { deep: true });
function fillSample() {
  generated = sampleFor(sampleType.value);
  text.value = generated;
  out.value = null;
  parseError.value = '';
}
watch(() => props.sample, (s) => { if (s) { text.value = s; out.value = null; } });
const out = ref<DryRun | null>(null);
const error = ref<unknown>(null);
const parseError = ref('');
const busy = ref(false);

async function test() {
  parseError.value = '';
  error.value = null;
  let message: unknown;
  try { message = JSON.parse(text.value); } catch (err) { out.value = null; parseError.value = `The sample is not valid JSON: ${(err as Error).message}`; return; }
  if (!message || typeof message !== 'object' || Array.isArray(message)) { out.value = null; parseError.value = 'The sample must be a JSON object, like {"type": "...", "data": {...}}.'; return; }
  busy.value = true;
  try {
    const body = { message: message as Record<string, unknown>, ...(props.draft ? { config: props.draft as unknown as Record<string, unknown> } : {}) };
    out.value = (await api.post('/integrations/{key}/dry-run', { path: { key: props.integKey }, body })).data;
    emit('problems', []);
  } catch (err) {
    out.value = null;
    error.value = err;
    const problems = (err as { body?: { details?: { problems?: { path: string; message: string }[] } } }).body?.details?.problems;
    if (problems) emit('problems', problems);
  } finally {
    busy.value = false;
  }
}

const headline = computed(() => {
  const o = out.value;
  if (!o) return '';
  if (o.status === 'failed') return `Would fail: ${(o.error as { message?: string } | null)?.message ?? 'unknown error'}`;
  if (o.status === 'ignored') return `Would be ignored: ${(o.result as { reason?: string } | null)?.reason ?? ''}`;
  return 'Would be processed';
});
const json = (v: unknown) => JSON.stringify(v, null, 2);
const hasValues = (v: unknown) => !!v && Object.keys(v as object).length > 0;
</script>

<template>
  <div class="dry-run">
    <p class="muted small">
      Paste a message as the sender would post it. The test looks jobs up and checks workflow guards, but creates, changes and sends nothing,
      and nothing is logged.<template v-if="draft"> It uses your unsaved mapping.</template>
    </p>
    <div v-if="types.length" class="btn-row sample-pick">
      <label class="inline">Sample of
        <select v-model="sampleType">
          <option v-for="t in types" :key="t" :value="t">{{ t }}</option>
        </select>
      </label>
      <button type="button" class="small" @click="fillSample">Fill in a sample</button>
      <span class="muted small">Its expected fields get placeholder values; replace them with real ones.</span>
    </div>
    <label>Sample message (JSON)
      <textarea
        v-model="text" class="json-edit" rows="10" spellcheck="false" :aria-invalid="parseError ? 'true' : undefined"
        :aria-describedby="parseError ? 'dry-parse-error' : undefined"
      />
    </label>
    <p v-if="parseError" id="dry-parse-error" class="error" role="alert">{{ parseError }}</p>
    <ProblemAlert :error="error" />
    <div class="btn-row"><button type="button" class="primary" :disabled="busy" @click="test">{{ busy ? 'Testing…' : 'Test message' }}</button></div>

    <section v-if="out" class="dry-result" aria-live="polite">
      <p class="dry-headline" :class="out.status">
        <span class="pill" :class="out.status">{{ out.status }}</span> {{ headline }}
      </p>
      <p v-if="out.type && !out.matched" class="muted small">No message type <code>{{ out.type }}</code> in the mapping.</p>
      <ol v-if="out.operations.length" class="dry-ops plain">
        <li v-for="o in out.operations" :key="o.step" :class="o.status">
          <div class="dry-op-head">
            <span class="step-no">Step {{ o.step }}</span>
            <strong>{{ o.label }}</strong>
            <span class="pill" :class="o.status === 'run' ? 'processed' : o.status === 'failed' ? 'failed' : 'ignored'">{{ STATUS_LABELS[o.status] ?? o.status }}</span>
          </div>
          <div class="small">{{ o.summary }}</div>
          <details v-if="hasValues(o.values)" class="small">
            <summary>Values</summary>
            <dl class="kv dry-values">
              <template v-for="(v, k) in o.values" :key="k"><dt>{{ SETTING_LABELS[String(k)] ?? k }}</dt><dd><code>{{ typeof v === 'string' ? v : JSON.stringify(v) }}</code></dd></template>
            </dl>
          </details>
        </li>
      </ol>
      <details v-if="hasValues(out.values)" class="small">
        <summary>Named values</summary>
        <pre class="json">{{ json(out.values) }}</pre>
      </details>
      <details v-if="out.status === 'processed' && hasValues(out.result)" class="small" open>
        <summary>Result</summary>
        <pre class="json">{{ json(out.result) }}</pre>
      </details>
    </section>
  </div>
</template>
