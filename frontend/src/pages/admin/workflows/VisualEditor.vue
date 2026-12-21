<script setup lang="ts">
// Visual workflow editor: a draggable stage canvas plus a side panel for stages, transitions, guards and actions.
// It edits a plain definition object and reports every change as JSON text; the Edit draft tab owns saving.
//
// Stage positions are NOT stored in the definition: StageDef has additionalProperties:false, so a `ui` field
// would fail validation. They live in localStorage per workflow key, with the automatic layout as fallback.
import { computed, nextTick, onMounted, reactive, ref, shallowRef, watch } from 'vue';
import '@/shared/migrate-storage';
import { confirmDialog } from '@/shared/dialogs';
import { humanize } from '@/shared/format';
import { idOf } from '../identity';
import { categoryPairs, rolePairs, uniqueKey } from './catalog';
import EdChecks from './editor/EdChecks.vue';
import EdInput from './editor/EdInput.vue';
import EdSelect from './editor/EdSelect.vue';
import ItemList from './editor/ItemList.vue';
import { NODE_H as H, NODE_W as W, autoLayout } from './layout';
import type { Definition, Lookups, Stage, Transition } from './types';

export interface Problem { path: string; message: string }
type Sel = { kind: 'stage'; obj: Stage } | { kind: 'transition'; obj: Transition };

const props = defineProps<{ text: string; loadStamp: number; workflowKey: string; readOnly: boolean; lookups: Lookups; problems: Problem[] }>();
const emit = defineEmits<{ change: [text: string] }>();

const model = ref<Definition | null>(null);
const sel = shallowRef<Sel | null>(null);
const pos = reactive<Record<string, { x: number; y: number }>>({});
const canvas = ref<HTMLElement | null>(null);
const svgEl = ref<SVGSVGElement | null>(null);
const connect = ref<{ x1: number; y1: number; x2: number; y2: number; over: string | null } | null>(null);

const posKey = (wf: string) => `fieldline.admin.stagePositions.${wf}`;
const stageByKey = (k: string) => model.value?.stages.find((s) => s.key === k);
const stageName = (k: string) => (k === '*' ? 'any open stage' : stageByKey(k)?.name || k || '(none)');

// ---- Loading: a new definition arrives as text (a version was picked, or the JSON view was edited) ----

let skip = false;
function load() {
  let def: Definition;
  try { def = JSON.parse(props.text) as Definition; } catch { return; }
  const prev = sel.value && { kind: sel.value.kind, key: sel.value.obj.key };
  for (const k of ['stages', 'transitions'] as const) if (!Array.isArray(def[k])) def[k] = [];
  for (const t of def.transitions) if (!Array.isArray(t.from)) t.from = [];
  skip = true;
  model.value = def;
  loadPositions();
  const live = model.value as Definition; // the reactive view of def: selections must hold these, not the raw objects
  const list: { key: string }[] = prev?.kind === 'stage' ? live.stages : prev?.kind === 'transition' ? live.transitions : [];
  const found = prev && list.find((x) => x.key === prev.key);
  sel.value = found ? ({ kind: prev.kind, obj: found } as Sel) : null;
}
onMounted(load);
watch(() => props.loadStamp, load);

// Every edit of the model is reported as JSON text (the load above is not an edit).
watch(model, () => {
  if (skip) { skip = false; return; }
  if (model.value) emit('change', JSON.stringify(model.value, null, 2));
}, { deep: true });

function savePositions() {
  if (props.readOnly || !model.value) return;
  const o: Record<string, { x: number; y: number }> = {};
  for (const s of model.value.stages) if (pos[s.key]) o[s.key] = pos[s.key]!;
  try { localStorage.setItem(posKey(props.workflowKey), JSON.stringify(o)); } catch { /* storage full or blocked: positions just reset */ }
}

function loadPositions() {
  const def = model.value as Definition;
  let stored: Record<string, { x: number; y: number }> = {};
  try { stored = (JSON.parse(localStorage.getItem(posKey(props.workflowKey)) ?? '{}') as typeof stored) || {}; } catch { /* ignore */ }
  const auto = autoLayout(def, canvas.value?.clientWidth);
  for (const k of Object.keys(pos)) delete pos[k];
  for (const s of def.stages) {
    const p = stored[s.key];
    pos[s.key] = p && Number.isFinite(p.x) && Number.isFinite(p.y) ? { x: p.x, y: p.y } : auto.get(s.key) ?? { x: 30, y: 40 };
  }
}

const posOf = (k: string) => pos[k] ?? { x: 30, y: 40 };

// ---- Problems the server found, attached to the stage or transition they are about ----

type Target = { kind: 'stage' | 'transition'; obj: Stage | Transition } | { kind: 'settings' } | null;
function targetOfPath(path: string): Target {
  const m = path.match(/^\/(stages|transitions)\/(\d+)/);
  if (m && model.value) return { kind: m[1] === 'stages' ? 'stage' : 'transition', obj: model.value[m[1] as 'stages' | 'transitions'][Number(m[2])] as Stage | Transition };
  return /^\/(initialStage|onCreate)/.test(path) ? { kind: 'settings' } : null;
}
const targeted = computed(() => props.problems.map((p) => ({ ...p, target: model.value ? targetOfPath(p.path) : null })));
const isBad = (obj: unknown) => targeted.value.some((p) => p.target && 'obj' in p.target && p.target.obj === obj);
const hereProblems = computed(() => targeted.value.filter((p) => p.target && (sel.value ? 'obj' in p.target && p.target.obj === sel.value.obj : p.target.kind === 'settings')));

function selectPath(path: string): boolean {
  const t = targetOfPath(path);
  if (!t) return false;
  sel.value = t.kind === 'settings' ? null : (t as Sel);
  return true;
}

// ---- Canvas ----

const clip = (p: { x: number; y: number }, toward: { x: number; y: number }) => {
  const cx = p.x + W / 2, cy = p.y + H / 2, dx = toward.x - cx, dy = toward.y - cy;
  if (!dx && !dy) return { x: cx, y: cy };
  const s = Math.min((W / 2) / Math.abs(dx || 1e-9), (H / 2) / Math.abs(dy || 1e-9));
  return { x: cx + dx * s, y: cy + dy * s };
};

const edges = computed(() => {
  const def = model.value;
  if (!def) return [];
  // Several transitions between the same two stages fan out so each stays clickable.
  const list: { t: Transition; ti: number; from: string; id: string | null; n?: number; count?: number }[] = [];
  const groups = new Map<string, number>();
  def.transitions.forEach((t, ti) => {
    for (const f of t.from ?? []) {
      const id = f === '*' || f === t.to ? null : [f, t.to].sort().join('\u0000');
      list.push({ t, ti, from: f, id });
      if (id) groups.set(id, (groups.get(id) ?? 0) + 1);
    }
  });
  const seen = new Map<string, number>();
  for (const e of list) if (e.id) { e.n = seen.get(e.id) ?? 0; e.count = groups.get(e.id); seen.set(e.id, e.n + 1); }
  const anyCount = new Map<string, number>();
  const out: { ti: number; t: Transition; d: string; lx: number; ly: number; label: string; any: boolean; key: string }[] = [];
  for (const e of list) {
    const b = posOf(e.t.to);
    if (!stageByKey(e.t.to)) continue;
    let d: string, lx: number, ly: number, anyLabel: string | null = null;
    if (e.from === '*') {
      const n = anyCount.get(e.t.to) ?? 0;
      anyCount.set(e.t.to, n + 1);
      const y = b.y + H / 2 + (n - 0.5) * 12 * (n ? 1 : 0) + n * 6;
      d = `M${b.x - 62},${y} L${b.x},${y}`;
      lx = b.x - 66; ly = y + 3; anyLabel = 'any';
    } else {
      if (!stageByKey(e.from)) continue;
      const a = posOf(e.from);
      if (e.from === e.t.to) {
        d = `M${a.x + W * 0.3},${a.y} C${a.x + W * 0.3},${a.y - 46} ${a.x + W * 0.7},${a.y - 46} ${a.x + W * 0.7},${a.y}`;
        lx = a.x + W / 2; ly = a.y - 38;
      } else {
        const ca = { x: a.x + W / 2, y: a.y + H / 2 }, cb = { x: b.x + W / 2, y: b.y + H / 2 };
        const mid = { x: (ca.x + cb.x) / 2, y: (ca.y + cb.y) / 2 };
        const [lo] = [e.from, e.t.to].sort();
        const sign = e.from === lo ? 1 : -1;
        const len = Math.hypot(cb.x - ca.x, cb.y - ca.y) || 1;
        const off = ((e.n ?? 0) - ((e.count ?? 1) - 1) / 2) * 44 * ((e.count ?? 1) > 1 ? 1 : 0);
        const nx = (-(cb.y - ca.y) / len) * sign, ny = ((cb.x - ca.x) / len) * sign;
        const c = { x: mid.x + nx * off * 2, y: mid.y + ny * off * 2 };
        const p0 = clip(a, c), p1 = clip(b, c);
        d = `M${p0.x},${p0.y} Q${c.x},${c.y} ${p1.x},${p1.y}`;
        lx = 0.25 * p0.x + 0.5 * c.x + 0.25 * p1.x; ly = 0.25 * p0.y + 0.5 * c.y + 0.25 * p1.y - 4;
      }
    }
    const label = anyLabel ?? (e.t.name.length > 28 ? `${e.t.name.slice(0, 27)}…` : e.t.name);
    out.push({ ti: e.ti, t: e.t, d, lx, ly, label, any: !!anyLabel, key: `${e.ti}:${e.from}` });
  }
  return out;
});

const size = computed(() => {
  const ps = Object.values(pos);
  const maxX = Math.max(0, ...ps.map((p) => p.x)), maxY = Math.max(0, ...ps.map((p) => p.y));
  return { width: Math.max(900, maxX + W + 80), height: Math.max(460, maxY + H + 70) };
});

const nodeName = (s: Stage) => ((s.name ?? '').length > 24 ? `${s.name.slice(0, 23)}…` : s.name ?? '');
const nodeSub = (s: Stage) => [s.department ? humanize(s.department) : s.category, s.slaHours ? `SLA ${s.slaHours}h` : ''].filter(Boolean).join(' · ');
const isSel = (obj: unknown) => !!sel.value && sel.value.obj === obj;

const toLocal = (e: PointerEvent) => { const r = (svgEl.value as SVGSVGElement).getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };

function select(next: Sel | null) { sel.value = next; }

function startDrag(e: PointerEvent, s: Stage) {
  if (e.button !== 0) return;
  select({ kind: 'stage', obj: s });
  canvas.value?.focus({ preventScroll: true });
  if (props.readOnly) return;
  const g = e.currentTarget as SVGGElement;
  const start = toLocal(e), orig = { ...posOf(s.key) };
  let moved = false;
  g.setPointerCapture(e.pointerId);
  const move = (ev: PointerEvent) => {
    const p = toLocal(ev);
    if (!moved && Math.hypot(p.x - start.x, p.y - start.y) < 4) return;
    moved = true;
    pos[s.key] = { x: Math.max(0, Math.round(orig.x + p.x - start.x)), y: Math.max(0, Math.round(orig.y + p.y - start.y)) };
  };
  const up = () => {
    g.removeEventListener('pointermove', move);
    g.removeEventListener('pointerup', up);
    g.removeEventListener('pointercancel', up);
    if (moved) savePositions();
  };
  g.addEventListener('pointermove', move);
  g.addEventListener('pointerup', up);
  g.addEventListener('pointercancel', up);
}

function startConnect(e: PointerEvent, s: Stage) {
  e.stopPropagation();
  e.preventDefault();
  const h = e.currentTarget as SVGElement;
  h.setPointerCapture(e.pointerId);
  const a = posOf(s.key);
  connect.value = { x1: a.x + W, y1: a.y + H / 2, x2: a.x + W, y2: a.y + H / 2, over: null };
  const hover = (ev: PointerEvent) => (document.elementFromPoint(ev.clientX, ev.clientY)?.closest?.('[data-stage]') as HTMLElement | null)?.dataset.stage ?? null;
  const move = (ev: PointerEvent) => {
    const p = toLocal(ev);
    if (connect.value) Object.assign(connect.value, { x2: p.x, y2: p.y, over: hover(ev) });
  };
  const up = (ev: PointerEvent) => {
    h.removeEventListener('pointermove', move);
    h.removeEventListener('pointerup', up);
    h.removeEventListener('pointercancel', up);
    const target = hover(ev);
    connect.value = null;
    if (ev.type === 'pointerup' && target && target !== s.key) addTransition(s.key, target);
  };
  h.addEventListener('pointermove', move);
  h.addEventListener('pointerup', up);
  h.addEventListener('pointercancel', up);
}

// ---- Model edits ----

/** A free place for a new stage near `p`: down the column first, then the next column, so it never covers another. */
function freeSpot(p: { x: number; y: number }): { x: number; y: number } {
  const taken = (q: { x: number; y: number }) => Object.values(pos).some((o) => Math.abs(o.x - q.x) < W + 24 && Math.abs(o.y - q.y) < H + 24);
  for (let col = 0; col < 40; col++) {
    for (let row = 0; row < 12; row++) {
      const q = { x: Math.max(0, Math.round(p.x + col * (W + 60))), y: Math.max(0, Math.round(p.y + row * (H + 30))) };
      if (!taken(q)) return q;
    }
  }
  return { x: p.x, y: size.value.height };
}

/** A new stage, placed clear of the others (near `near`, else at the top left of what the canvas shows). */
function createStage(name = 'New stage', department?: string, near?: string): Stage | null {
  const def = model.value;
  if (props.readOnly || !def) return null;
  const base = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').replace(/^(\d)/, 's_$1') || 'new_stage';
  const key = uniqueKey(base, new Set(def.stages.map((s) => s.key)));
  const stage: Stage = { key, name: name.trim() || 'New stage', category: 'active', ...(department ? { department } : {}) };
  const from = near && near !== '*' ? posOf(near) : null;
  pos[key] = freeSpot(from ? { x: from.x + W + 110, y: from.y } : { x: (canvas.value?.scrollLeft ?? 0) + 40, y: (canvas.value?.scrollTop ?? 0) + 40 });
  def.stages.push(stage);
  savePositions();
  return def.stages[def.stages.length - 1] as Stage;
}

function addStage() {
  const s = createStage();
  if (s) select({ kind: 'stage', obj: s });
}

function addTransition(from: string, to: string, name?: string) {
  const def = model.value;
  if (props.readOnly || !def) return;
  const key = uniqueKey(`${from === '*' ? 'any' : from}_to_${to}`.replace(/[^a-z0-9_]/g, '_'), new Set(def.transitions.map((t) => t.key)));
  def.transitions.push({ key, name: name?.trim() || `${stageName(from)} → ${stageName(to)}`, from: [from], to, roles: ['admin', 'dispatcher'] });
  select({ kind: 'transition', obj: def.transitions[def.transitions.length - 1] as Transition });
}

// ---- Add transition… (the form way to do what dragging from a stage's handle does) ----

const NEW = '__new__';
const adding = ref(false);
const tr = reactive({ from: '', to: '', name: '', stageName: '', department: '' });
const fromBox = ref<HTMLSelectElement | null>(null);
const addError = ref('');
const suggestedName = computed(() => (tr.to === NEW ? (tr.stageName.trim() ? `Move to ${tr.stageName.trim()}` : '') : tr.from && tr.to ? `${stageName(tr.from)} → ${stageName(tr.to)}` : ''));
async function openAddTransition() {
  const cur = sel.value;
  Object.assign(tr, { from: cur?.kind === 'stage' ? cur.obj.key : '', to: '', name: '', stageName: '', department: '' });
  addError.value = '';
  adding.value = true;
  await nextTick();
  fromBox.value?.focus();
}
function submitAddTransition() {
  if (!tr.from || !tr.to) { addError.value = 'Choose where the step starts and where it leads.'; return; }
  if (tr.to === NEW && !tr.stageName.trim()) { addError.value = 'Name the new stage.'; return; }
  let to = tr.to;
  if (to === NEW) {
    const s = createStage(tr.stageName, tr.department || undefined, tr.from);
    if (!s) return;
    to = s.key;
  }
  addTransition(tr.from, to, tr.name || suggestedName.value);
  adding.value = false;
}

async function removeStage(s: Stage) {
  const def = model.value;
  if (props.readOnly || !def) return;
  const touched = def.transitions.filter((t) => t.to === s.key || t.from.includes(s.key));
  const gone = touched.filter((t) => t.to === s.key || t.from.every((f) => f === s.key));
  const message = [
    gone.length ? `These transitions will be removed too: ${gone.map((t) => t.name).join(', ')}.` : '',
    touched.length > gone.length ? 'It is also removed as a source from other transitions.' : '',
  ].filter(Boolean).join(' ');
  if (!await confirmDialog({ title: `Delete stage “${s.name}”?`, message: message || undefined, okLabel: 'Delete stage', danger: true })) return;
  def.transitions = def.transitions.filter((t) => !gone.includes(t));
  for (const t of def.transitions) t.from = t.from.filter((f) => f !== s.key);
  def.stages = def.stages.filter((x) => x.key !== s.key);
  delete pos[s.key];
  if (def.initialStage === s.key) def.initialStage = def.stages[0]?.key ?? '';
  savePositions();
  sel.value = null;
}

function removeTransition(t: Transition) {
  const def = model.value;
  if (props.readOnly || !def) return;
  def.transitions = def.transitions.filter((x) => x !== t);
  sel.value = null;
}

function renameStage(s: Stage, oldKey: string, newKey: string) {
  const def = model.value as Definition;
  if (oldKey === newKey) return;
  for (const t of def.transitions) {
    t.from = t.from.map((f) => (f === oldKey ? newKey : f));
    if (t.to === oldKey) t.to = newKey;
  }
  if (def.initialStage === oldKey) def.initialStage = newKey;
  if (pos[oldKey]) { pos[newKey] = pos[oldKey]; delete pos[oldKey]; }
  s.key = newKey;
  savePositions();
}

function moveBy(s: Stage, dx: number, dy: number) {
  const p = posOf(s.key);
  pos[s.key] = { x: Math.max(0, p.x + dx), y: Math.max(0, p.y + dy) };
  savePositions();
}

/** The stage key box: committed on change (renaming rewrites the transitions that use it). */
const keyBox = ref('');
watch(() => (sel.value?.kind === 'stage' ? sel.value.obj : null), (s) => { keyBox.value = s?.key ?? ''; }, { immediate: true });
function commitKey(s: Stage) {
  const nk = keyBox.value.trim();
  if (model.value?.stages.some((x) => x !== s && x.key === nk)) { keyBox.value = s.key; return; }
  renameStage(s, s.key, nk);
}

function setInitial(s: Stage, e: Event) {
  const box = e.target as HTMLInputElement;
  if (box.checked && model.value) model.value.initialStage = s.key;
  else box.checked = true; // the initial stage can only be moved, not removed
}

const transitionFromOptions = computed(() => (model.value?.stages ?? []).map((x): [string, string] => [x.key, x.name || x.key]));
function setFrom(t: Transition, v: string[]) { t.from = v; }
function setRoles(t: Transition, v: string[]) { if (v.length) t.roles = v; else delete t.roles; }
function toggleAny(t: Transition, on: boolean) { t.from = on ? ['*'] : t.from.filter((f) => f !== '*'); }

// ---- Keyboard ----

function onKeydown(e: KeyboardEvent) {
  const el = e.target as HTMLElement;
  if (/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName) || (el.closest?.('summary') && e.key !== 'Escape')) return;
  const cur = sel.value;
  if (e.key === 'Escape') { if (cur) select(null); return; }
  if (props.readOnly || !cur) return;
  if (e.key === 'Delete') {
    e.preventDefault();
    if (cur.kind === 'stage') void removeStage(cur.obj); else removeTransition(cur.obj);
  } else if (cur.kind === 'stage' && e.key.startsWith('Arrow')) {
    e.preventDefault();
    const step = e.shiftKey ? 40 : 10;
    moveBy(cur.obj, e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0, e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0);
    void nextTick(() => canvas.value?.focus({ preventScroll: true }));
  }
}

defineExpose({ selectPath });
</script>

<template>
  <div class="ve" :class="{ readonly: readOnly }" @keydown="onKeydown">
    <div v-if="model" class="ve-main">
      <div class="ve-toolbar">
        <button v-if="!readOnly" type="button" @click="addStage">Add stage</button>
        <button v-if="!readOnly" id="add-transition" type="button" :aria-expanded="adding" aria-controls="ve-add-tr" @click="adding ? (adding = false) : openAddTransition()">Add transition…</button>
        <button type="button" @click="select(null)">Workflow settings</button>
        <span class="muted small">{{ readOnly ? 'Click a stage or a transition to see its settings.' : 'Drag stages to move them (or select one and use the arrow keys). Add a transition with the button, or drag from a stage’s round handle onto another stage.' }}</span>
      </div>
      <form v-if="adding && !readOnly" id="ve-add-tr" class="ve-add-tr" aria-label="Add transition" @submit.prevent="submitAddTransition" @keydown.esc.stop="adding = false">
        <div class="form-row">
          <label>From
            <select ref="fromBox" v-model="tr.from" required>
              <option value="" disabled>Choose a stage</option>
              <option v-for="[k, n] in transitionFromOptions" :key="k" :value="k">{{ n }}</option>
              <option value="*">Any open or active stage</option>
            </select>
          </label>
          <label>To
            <select v-model="tr.to" required>
              <option value="" disabled>Choose a stage</option>
              <option v-for="[k, n] in transitionFromOptions" :key="k" :value="k">{{ n }}</option>
              <option :value="NEW">New stage…</option>
            </select>
          </label>
          <label>Step name <input v-model="tr.name" :placeholder="suggestedName || 'e.g. Dispatch crew'" maxlength="120"></label>
        </div>
        <div v-if="tr.to === NEW" class="form-row">
          <label>New stage name <input v-model="tr.stageName" required placeholder="e.g. Awaiting permit"></label>
          <label>Department
            <select v-model="tr.department">
              <option value="">None</option>
              <option v-for="d in lookups.departments" :key="d.key" :value="d.key">{{ d.name }}</option>
            </select>
          </label>
        </div>
        <p class="error small" role="alert">{{ addError }}</p>
        <menu>
          <button type="button" @click="adding = false">Cancel</button>
          <button type="submit">Add transition</button>
        </menu>
      </form>
      <div ref="canvas" class="ve-canvas" tabindex="0" aria-label="Workflow canvas">
        <svg ref="svgEl" class="ve-svg" :width="size.width" :height="size.height" :viewBox="`0 0 ${size.width} ${size.height}`" role="group" aria-label="Workflow editor canvas" @click="select(null)">
          <defs>
            <marker id="ve-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" style="fill: var(--muted-2)" /></marker>
          </defs>
          <g>
            <g v-for="e in edges" :key="e.key" class="tedge" :class="{ bad: isBad(e.t), selected: isSel(e.t) }" :data-t="e.ti" @click.stop="select({ kind: 'transition', obj: e.t }); canvas?.focus({ preventScroll: true })">
              <path :d="e.d" class="edge" marker-end="url(#ve-arrow)" />
              <path :d="e.d" class="hit" />
              <text :x="e.lx" :y="e.ly" :text-anchor="e.any ? 'end' : 'middle'" class="edge-label">{{ e.label }}</text>
              <title>{{ e.t.name }} ({{ e.t.key }})</title>
            </g>
          </g>
          <g>
            <g
              v-for="s in model.stages" :key="idOf(s)" class="node" :class="[`cat-${s.category}`, { initial: s.key === model.initialStage, bad: isBad(s), selected: isSel(s), drop: connect?.over === s.key }]"
              :transform="`translate(${posOf(s.key).x},${posOf(s.key).y})`" :data-stage="s.key" tabindex="-1" @pointerdown="startDrag($event, s)" @click.stop
            >
              <rect :width="W" :height="H" rx="8" />
              <text x="10" y="21">{{ nodeName(s) }}</text>
              <text x="10" y="38" class="dept">{{ nodeSub(s) }}</text>
              <title>{{ s.name }} ({{ s.key }}) · {{ s.category }}</title>
              <circle v-if="!readOnly" :cx="W" :cy="H / 2" r="7" class="ve-handle" @pointerdown="startConnect($event, s)"><title>Drag onto another stage to add a transition</title></circle>
            </g>
          </g>
          <line v-if="connect" :x1="connect.x1" :y1="connect.y1" :x2="connect.x2" :y2="connect.y2" class="ve-rubber" />
        </svg>
      </div>
    </div>
    <aside v-if="model" class="ve-panel" aria-label="Details">
      <div class="ve-probs"><div v-for="(p, i) in hereProblems" :key="i" class="bad small">{{ p.message }}</div></div>
      <fieldset class="ve-fs" :disabled="readOnly">
        <template v-if="sel?.kind === 'stage'">
          <template v-for="s in [sel.obj]" :key="idOf(s)">
            <h3>Stage</h3>
            <label>Key <input v-model="keyBox" @change="commitKey(s)"><span class="small muted">Lowercase letters, digits and underscores. Renaming updates transitions that use it.</span></label>
            <EdInput :obj="s" prop="name" label="Name" :optional="false" />
            <EdSelect :obj="s" prop="category" label="Category" :options="categoryPairs()" />
            <EdSelect :obj="s" prop="department" label="Department" :options="lookups.departments.map((d): [string, string] => [d.key, d.name])" none="None" />
            <EdInput :obj="s" prop="slaHours" label="SLA (hours)" kind="number" :min="0" />
            <EdInput :obj="s" prop="description" label="Description" kind="area" />
            <label class="inline ve-check"><input type="checkbox" :checked="model.initialStage === s.key" @change="setInitial(s, $event)">This is the initial stage</label>
            <button v-if="!readOnly" type="button" class="danger" @click="removeStage(s)">Delete stage…</button>
          </template>
        </template>
        <template v-else-if="sel?.kind === 'transition'">
          <template v-for="t in [sel.obj]" :key="idOf(t)">
            <h3>Transition</h3>
            <EdInput :obj="t" prop="key" label="Key" :optional="false" />
            <EdInput :obj="t" prop="name" label="Name" :optional="false" />
            <label>From
              <div>
                <label class="inline ve-check"><input type="checkbox" :checked="t.from.includes('*')" @change="toggleAny(t, ($event.target as HTMLInputElement).checked)">Any open or active stage (*)</label>
                <EdChecks v-if="!t.from.includes('*')" :options="transitionFromOptions" :current="t.from" @update="setFrom(t, $event)" />
              </div>
            </label>
            <EdSelect :obj="t" prop="to" label="To" :options="transitionFromOptions" />
            <label>Who can do this (none checked = any role)<EdChecks :options="rolePairs(t.roles ?? [])" :current="t.roles ?? []" @update="setRoles(t, $event)" /></label>
            <label class="inline ve-check"><input type="checkbox" :checked="!!t.onBooking" @change="($event.target as HTMLInputElement).checked ? (t.onBooking = true) : delete t.onBooking"> Happens by itself when a crew is booked (if its checks pass)</label>
            <EdInput :obj="t" prop="description" label="Description" kind="area" />
            <h4>Allowed when</h4>
            <ItemList :owner="t" prop="guards" kind="guard" :lookups="lookups" />
            <h4>Workflow actions</h4>
            <ItemList :owner="t" prop="actions" kind="action" :lookups="lookups" />
            <button v-if="!readOnly" type="button" class="danger" @click="removeTransition(t)">Delete transition</button>
          </template>
        </template>
        <template v-else>
          <h3>Workflow settings</h3>
          <p v-if="readOnly" class="small muted">Read-only. Start a draft to change it.</p>
          <p v-else class="small muted">Click a stage or a transition to edit it.</p>
          <EdSelect :obj="model" prop="initialStage" label="Initial stage" :options="transitionFromOptions" />
          <h4>Workflow actions when a job is created</h4>
          <ItemList :owner="model" prop="onCreate" kind="action" :lookups="lookups" />
        </template>
      </fieldset>
    </aside>
  </div>
</template>
