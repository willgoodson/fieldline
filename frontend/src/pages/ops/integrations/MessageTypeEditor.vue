<script setup lang="ts">
// One message type: what the sender sends (type, expected fields), values worked out from it, the steps it runs and
// what the log records.
import { computed, inject, nextTick, ref } from 'vue';
import ExprMapEditor from './ExprMapEditor.vue';
import StepEditor from './StepEditor.vue';
import { FIELD_TYPE_LABELS, newStep, PROBLEMS, problemsAt, type MessageCfg, type OpSpec } from './mapping';

const props = defineProps<{ path: string; ops: OpSpec[]; fieldTypes: string[]; open?: boolean }>();
const msg = defineModel<MessageCfg>({ required: true });
const emit = defineEmits<{ remove: []; duplicate: [] }>();
const all = inject(PROBLEMS, ref([]));
const uid = `m${Math.random().toString(36).slice(2, 9)}`;

const specOf = (op: string) => props.ops.find((o) => o.op === op) ?? null;
// "Add at least one step" is re-checked live: it goes away as soon as a step is added, without waiting for the next save.
const stale = (path: string, text: string) => path === `${props.path}/steps` && /at least one step/i.test(text) && msg.value.steps.length > 0;
const errorCount = computed(() => all.value.filter((p) => (p.path === props.path || p.path.startsWith(`${props.path}/`)) && !stale(p.path, p.message)).length);
const at = (sub: string) => problemsAt(all.value, `${props.path}/${sub}`).filter((e) => !stale(`${props.path}/${sub}`, e));
// Steps get a stable key, so moving one does not re-use another step's editor.
let seq = 0;
const keys = new WeakMap<object, number>();
const keyOf = (s: object) => { if (!keys.has(s)) keys.set(s, ++seq); return keys.get(s)!; };

const addOp = ref('');
const stepList = ref<HTMLElement | null>(null);
/** Adds the chosen step at the end, then brings it into view with the cursor in its first box. */
async function addStep() {
  const spec = specOf(addOp.value);
  if (!spec) return;
  msg.value.steps.push(newStep(spec));
  addOp.value = '';
  await nextTick();
  const li = stepList.value?.querySelector<HTMLElement>(':scope > li.step:last-child');
  if (!li) return;
  (li.querySelector<HTMLElement>('.step-fields input, .step-fields select') ?? li).focus();
  li.scrollIntoView({ block: 'nearest' });
}
function move(i: number, delta: number) {
  const s = msg.value.steps;
  const [x] = s.splice(i, 1);
  s.splice(i + delta, 0, x!);
}
const fields = computed(() => msg.value.fields ?? []);
const lets = computed(() => msg.value.let ?? []);
const result = computed({
  get: () => msg.value.result ?? {},
  set: (v: Record<string, string>) => { msg.value.result = v; },
});
</script>

<template>
  <details class="msg-type" :open="open || errorCount > 0">
    <summary>
      <code>{{ msg.type || 'new message type' }}</code>
      <span class="muted small">{{ msg.description }}</span>
      <span class="muted small">{{ msg.steps.length }} step{{ msg.steps.length === 1 ? '' : 's' }}</span>
      <span v-if="errorCount" class="pill failed">{{ errorCount }} problem{{ errorCount === 1 ? '' : 's' }}</span>
    </summary>
    <div class="msg-type-body">
      <div class="form-row">
        <label><span>Message type<span class="req" aria-hidden="true"> *</span></span>
          <input v-model="msg.type" type="text" spellcheck="false" placeholder="e.g. order.created" :aria-invalid="at('type').length > 0" :aria-describedby="at('type').length ? `${uid}-type-err` : undefined">
          <span v-if="at('type').length" :id="`${uid}-type-err`" class="error small">{{ at('type').join(' ') }}</span>
        </label>
        <label>Description <input v-model="msg.description" type="text" placeholder="What the sender means by it"></label>
      </div>

      <section class="msg-section">
        <h4>Expected fields <span class="muted small">checked before anything runs; a message without them fails</span></h4>
        <div v-if="fields.length" class="table-wrap"><table class="grid compact">
          <thead><tr><th>Path in <code>data</code></th><th>Type</th><th>Required</th><th /></tr></thead>
          <tbody>
            <tr v-for="(f, i) in fields" :key="i">
              <td>
                <input v-model="f.path" class="expr" type="text" spellcheck="false" placeholder="orderId" :aria-label="`Path of field ${i + 1}`">
                <span v-for="e in at(`fields/${i}/path`)" :key="e" class="error small">{{ e }}</span>
              </td>
              <td>
                <select v-model="f.type" :aria-label="`Type of field ${i + 1}`">
                  <option v-for="t in fieldTypes" :key="t" :value="t">{{ FIELD_TYPE_LABELS[t] ?? t }}</option>
                </select>
              </td>
              <td><input v-model="f.required" type="checkbox" :aria-label="`Field ${i + 1} is required`"></td>
              <td class="num"><button type="button" class="small" :aria-label="`Remove expected field ${f.path || i + 1}`" @click="fields.splice(i, 1)">Remove</button></td>
            </tr>
          </tbody>
        </table></div>
        <button type="button" class="small" @click="fields.push({ path: '', type: 'string', required: true })">Add expected field</button>
      </section>

      <section class="msg-section">
        <h4>Named values <span class="muted small">worked out once, then used by name in the steps</span></h4>
        <div v-for="(l, i) in lets" :key="i" class="expr-row">
          <input v-model="l.name" class="expr-name" type="text" spellcheck="false" placeholder="name" :aria-label="`Name of value ${i + 1}`">
          <input v-model="l.value" class="expr" type="text" spellcheck="false" placeholder="e.g. settings.jobTypes[data.orderType]" :aria-label="`Value of ${l.name || `value ${i + 1}`}`">
          <button type="button" class="small" :aria-label="`Remove named value ${l.name || i + 1}`" @click="lets.splice(i, 1)">Remove</button>
          <span v-for="e in [...at(`let/${i}/name`), ...at(`let/${i}/value`)]" :key="e" class="error small expr-row-error">{{ e }}</span>
        </div>
        <button type="button" class="small" @click="lets.push({ name: '', value: '' })">Add named value</button>
      </section>

      <section class="msg-section">
        <h4>Steps <span class="muted small">run in order; a step can be limited with "Only when"</span></h4>
        <p v-for="e in at('steps')" :key="e" class="error small">{{ e }}</p>
        <ol ref="stepList" class="steps plain">
          <StepEditor
            v-for="(s, i) in msg.steps" :key="keyOf(s)" v-model="msg.steps[i]!" :spec="specOf(s.op)" :path="`${path}/steps/${i}`"
            :index="i" :count="msg.steps.length" @move="move(i, $event)" @remove="msg.steps.splice(i, 1)"
          />
        </ol>
        <div class="expr-add">
          <select v-model="addOp" aria-label="Operation for the new step">
            <option value="">Choose an operation…</option>
            <option v-for="o in ops" :key="o.op" :value="o.op">{{ o.label }}</option>
          </select>
          <button type="button" class="small" :disabled="!addOp" @click="addStep">Add step</button>
        </div>
      </section>

      <section class="msg-section">
        <h4>Result <span class="muted small">what the message log shows for a processed message</span></h4>
        <ExprMapEditor v-model="result" :path="`${path}/result`" add-label="Add result entry" name-label="name" />
      </section>

      <div class="btn-row">
        <button type="button" class="small" :aria-label="`Duplicate message type ${msg.type || 'without a type'}`" @click="emit('duplicate')">Duplicate message type</button>
        <button type="button" class="small danger" :aria-label="`Remove message type ${msg.type || 'without a type'}`" @click="emit('remove')">Remove message type</button>
      </div>
    </div>
  </details>
</template>
