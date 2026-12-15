<script setup lang="ts">
// The "Edit draft" tab: the visual editor or the raw JSON of a workflow draft, checked against the server as you type.
// The text and name are the parent's (v-model); the parent saves, publishes and discards.
import { nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { api } from '@/shared/api';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';
import { jsonErrorAt, locatePath } from './jsonText';
import { asBody, type Definition, type Lookups } from './types';
import VisualEditor, { type Problem } from './VisualEditor.vue';
import WorkflowDiagram from './WorkflowDiagram.vue';

const props = defineProps<{
  workflowKey: string; hasDraft: boolean; shownVersion: number | null; lookups: Lookups;
  /** Bumped whenever the parent puts a new text in (a version or the draft was loaded). */
  loadStamp: number; dirty: boolean;
}>();
const emit = defineEmits<{ start: []; save: []; discard: []; publish: [] }>();
const text = defineModel<string>('text', { required: true });
const name = defineModel<string>('name', { required: true });

const mode = ref<'visual' | 'json'>('visual');
const textarea = ref<HTMLTextAreaElement | null>(null);
const visual = ref<InstanceType<typeof VisualEditor> | null>(null);
const veStamp = ref(0);
const valid = ref(false);
const parseError = ref<{ message: string; line?: number; col?: number; pos?: number } | null>(null);
const problems = ref<Problem[]>([]);
const apiError = ref('');
const previewDef = ref<Definition | null>(null);
let timer: ReturnType<typeof setTimeout> | undefined;

function setMode(next: 'visual' | 'json') {
  if (next === 'visual') {
    let def: unknown;
    try { def = JSON.parse(text.value); } catch (err) {
      toast(`Fix the JSON first (${(err as Error).message}); the visual editor needs valid JSON.`, 'err');
      next = 'json';
    }
    if (def !== undefined) {
      if (typeof def !== 'object' || def === null || Array.isArray(def)) { toast('The definition must be a JSON object.', 'err'); next = 'json'; } else veStamp.value += 1;
    }
  }
  mode.value = next;
  if (next === 'visual') validateSoon(0);
}

watch(() => props.loadStamp, () => { veStamp.value += 1; validateSoon(0); });
watch(text, () => validateSoon());
watch(() => props.hasDraft, () => validateSoon(0));

function validateSoon(delay = 350) {
  clearTimeout(timer);
  timer = setTimeout(validate, delay);
}
onBeforeUnmount(() => clearTimeout(timer));

async function validate() {
  if (!props.hasDraft) {
    // Read-only: just show what is there.
    parseError.value = null; problems.value = []; apiError.value = '';
    try { previewDef.value = JSON.parse(text.value) as Definition; } catch { previewDef.value = null; }
    return;
  }
  let def: Definition;
  try {
    def = JSON.parse(text.value) as Definition;
  } catch (err) {
    const at = jsonErrorAt(text.value, err as Error);
    parseError.value = { message: (err as Error).message, ...(at ?? {}) };
    valid.value = false;
    return;
  }
  parseError.value = null;
  previewDef.value = def;
  try {
    const { data } = await api.post('/workflows/validate', { body: { definition: asBody(def) } });
    apiError.value = '';
    valid.value = data.valid;
    problems.value = data.valid ? [] : data.problems;
  } catch (err) {
    apiError.value = describeError(err);
  }
}

function selectRange(start: number, end: number) {
  const ta = textarea.value;
  if (!ta) return;
  ta.focus();
  ta.setSelectionRange(start, end);
  const line = ta.value.slice(0, start).split('\n').length - 1;
  const lh = parseFloat(getComputedStyle(ta).lineHeight) || 17;
  ta.scrollTop = Math.max(0, (line - 4) * lh);
}

async function jumpToPath(path: string) {
  if (mode.value === 'visual') {
    if (visual.value?.selectPath(path)) return;
    setMode('json');
    await nextTick();
  }
  const r = locatePath(text.value, path);
  if (r) selectRange(r.start, r.end);
}

function onTab(e: KeyboardEvent) {
  const ta = e.target as HTMLTextAreaElement;
  if (e.key !== 'Tab' || ta.readOnly) return;
  e.preventDefault();
  ta.setRangeText('  ', ta.selectionStart, ta.selectionEnd, 'end');
  text.value = ta.value;
}
</script>

<template>
  <div>
    <div v-if="!hasDraft" class="draft-start">
      <p><strong>You're looking at v{{ shownVersion }}, read-only.</strong> <span class="muted">Start a draft to change it; it becomes the next version when you publish it.</span></p>
      <button id="start-draft" type="button" class="primary" @click="emit('start')">Start a draft</button>
    </div>
    <p v-else class="muted small">
      The draft becomes the next version when published. Jobs already running keep their version unless you migrate them
      (In-flight jobs tab). The definition is checked as you type.
    </p>
    <div class="mode-toggle" role="group" aria-label="Editor view">
      <button id="mode-visual" type="button" :aria-pressed="mode === 'visual'" @click="setMode('visual')">Visual</button>
      <button id="mode-json" type="button" :aria-pressed="mode === 'json'" @click="setMode('json')">JSON</button>
    </div>
    <div id="edit-grid" class="edit-grid" :class="{ 'visual-mode': mode === 'visual' }">
      <div>
        <label>Name <input id="draft-name" :value="name" :readonly="!hasDraft" @input="name = ($event.target as HTMLInputElement).value"></label>
        <div v-show="mode === 'visual'" id="visual" class="ve-host">
          <VisualEditor ref="visual" :text="text" :load-stamp="veStamp" :workflow-key="workflowKey" :read-only="!hasDraft" :lookups="lookups" :problems="hasDraft ? problems : []" @change="text = $event" />
        </div>
        <label v-show="mode === 'json'" id="json-wrap" class="grow">Definition (JSON)
          <textarea id="draft-json" ref="textarea" spellcheck="false" rows="28" :value="text" :readonly="!hasDraft" @input="text = ($event.target as HTMLTextAreaElement).value" @keydown="onTab" />
        </label>
      </div>
      <div>
        <h3>Checks</h3>
        <div id="problems" class="problems">
          <p v-if="!hasDraft" class="muted">Checks run while you edit a draft.</p>
          <button v-else-if="parseError" type="button" class="bad link" title="Jump to the error" @click="parseError.pos !== undefined && selectRange(parseError.pos, parseError.pos + 1)">
            Not valid JSON{{ parseError.line ? ` at line ${parseError.line}, column ${parseError.col}` : '' }}: {{ parseError.message }}
          </button>
          <div v-else-if="apiError" class="bad">{{ apiError }}</div>
          <div v-else-if="valid" class="ok">✓ Definition is valid</div>
          <button v-for="(p, i) in problems" v-else :key="i" type="button" class="bad link" title="Jump to this in the definition" @click="jumpToPath(p.path)"><code>{{ p.path }}</code> {{ p.message }}</button>
        </div>
        <div v-show="mode === 'json'" id="preview-wrap">
          <h3>Preview</h3>
          <WorkflowDiagram id="draft-diagram" :def="previewDef" compact />
        </div>
      </div>
    </div>
    <menu v-if="hasDraft" class="actions">
      <template v-if="hasDraft">
        <button id="save-draft" type="button" @click="emit('save')">Save draft</button>
        <button id="discard-draft" type="button" class="danger" @click="emit('discard')">Discard draft…</button>
        <button id="publish" type="button" class="primary" :disabled="!valid" @click="emit('publish')">Publish draft…</button>
        <span v-if="dirty" id="dirty-note" class="dirty">Unsaved changes</span>
      </template>
    </menu>
  </div>
</template>
