// Visual workflow editor: a draggable stage canvas plus a side panel for stages, transitions, guards and actions.
// It edits a plain definition object and reports every change as JSON text; the Edit draft tab owns saving.
//
// Stage positions are NOT stored in the definition: StageDef has additionalProperties:false, so a `ui` field
// would fail validation. They live in localStorage per workflow key, with the automatic layout as fallback.
import { el, humanize } from '/shared/app.js';

const SVGNS = 'http://www.w3.org/2000/svg';
const svg = (tag, attrs = {}, ...kids) => {
  const n = document.createElementNS(SVGNS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  n.append(...kids);
  return n;
};

const W = 170, H = 52;
const ROLE_LIST = ['admin', 'dispatcher', 'department_lead', 'technician', 'contractor', 'service'];
const CATEGORIES = ['open', 'active', 'done', 'cancelled'];
const ATTACHMENT_KINDS = ['photo', 'document', 'redline', 'as_built', 'signature', 'other'];
const USAGE_KINDS = ['labor', 'material', 'equipment', 'unit'];
const PRIORITIES = ['emergency', 'high', 'normal', 'low'];
const posKey = (wf) => `jms.admin.stagePositions.${wf}`;

const pairs = (arr) => arr.map((x) => [x, humanize(x)]);

// ---- Type catalogues: label, default, and form fields (custom forms are handled by name) ----

/** Fields of the job types that use this workflow (all job types when none do yet): [key, label]. */
function jobFieldOptions(lookups) {
  const mine = lookups.jobTypes.filter((j) => j.workflowKey === lookups.workflowKey);
  const seen = new Map();
  for (const jt of mine.length ? mine : lookups.jobTypes) {
    for (const [k, p] of Object.entries(jt.customFieldSchema?.properties ?? {})) {
      if (!seen.has(k)) seen.set(k, `${p.title ?? k.replaceAll('_', ' ')}${mine.length ? '' : ` (${jt.name})`}`);
    }
  }
  return [...seen];
}

const GUARDS = {
  requiredFields: { label: 'Job fields filled in', make: (c) => ({ type: 'requiredFields', fields: [jobFieldOptions(c.lookups)[0]?.[0] ?? 'notes'] }), fields: [
    { name: 'fields', label: 'Job fields that must be filled in (the step asks for any that are empty)', kind: 'multi', options: 'jobFields' }] },
  requiredInput: { label: 'Ask the person for input', make: () => ({ type: 'requiredInput', fields: ['reason'] }), fields: [{ name: 'fields', label: 'Inputs asked for (comma separated)', kind: 'csv' }] },
  noOpenHolds: { label: 'No open holds', make: () => ({ type: 'noOpenHolds' }), fields: [{ name: 'holdTypes', label: 'Only these hold types (comma separated, blank = all)', kind: 'csv' }] },
  tasksComplete: { label: 'All tasks done', make: () => ({ type: 'tasksComplete' }), fields: [
    { name: 'scope', label: 'Which tasks', kind: 'select', options: [['stage', 'This stage (default)'], ['job', 'Whole job']], none: 'This stage (default)' },
    { name: 'department', label: 'Only this department', kind: 'select', options: 'departments', none: 'Any department' }] },
  fieldIn: { label: 'Job field has one of these values', make: () => ({ type: 'fieldIn', field: 'priority', values: ['high'] }), fields: [
    { name: 'field', label: 'Job field', kind: 'text' }, { name: 'values', label: 'Allowed values (comma separated)', kind: 'values' }] },
  hasLocation: { label: 'Job has a location', make: () => ({ type: 'hasLocation' }), fields: [] },
  assignedOrg: { label: 'Job is assigned to an organization', make: () => ({ type: 'assignedOrg' }), fields: [] },
  hasAssignment: { label: 'A crew is booked', make: () => ({ type: 'hasAssignment' }), fields: [] },
  formSubmitted: { label: 'Form submitted', make: (c) => ({ type: 'formSubmitted', form: c.lookups.forms[0]?.key ?? 'form' }), fields: [
    { name: 'form', label: 'Form', kind: 'select', options: 'forms', required: true },
    { name: 'scope', label: 'Counted over', kind: 'select', options: [['stage', 'Since entering this stage'], ['job', 'Whole job (default)']], none: 'Whole job (default)' }] },
  attachments: { label: 'Attachments added', make: () => ({ type: 'attachments', min: 1 }), fields: [
    { name: 'min', label: 'At least', kind: 'int', min: 1, required: true },
    { name: 'kind', label: 'Kind', kind: 'select', options: pairs(ATTACHMENT_KINDS), none: 'Any kind' },
    { name: 'tag', label: 'Tag', kind: 'text', optional: true },
    { name: 'scope', label: 'Counted over', kind: 'select', options: [['stage', 'Since entering this stage'], ['job', 'Whole job (default)']], none: 'Whole job (default)' }] },
  dependenciesComplete: { label: 'Every job it depends on is done', make: () => ({ type: 'dependenciesComplete' }), fields: [] },
  childrenComplete: { label: 'Child jobs finished', make: () => ({ type: 'childrenComplete' }), fields: [
    { name: 'jobTypes', label: 'Only these job types (none checked = all)', kind: 'multi', options: 'jobTypes' },
    { name: 'min', label: 'At least this many done', kind: 'int', min: 0 }] },
  usageRecorded: { label: 'Time & material recorded', make: () => ({ type: 'usageRecorded' }), fields: [
    { name: 'kind', label: 'Kind', kind: 'select', options: pairs(USAGE_KINDS), none: 'Any kind' },
    { name: 'code', label: 'Code', kind: 'text', optional: true },
    { name: 'min', label: 'At least', kind: 'int', min: 1 }] },
  usageReviewed: { label: 'Time & material reviewed', make: () => ({ type: 'usageReviewed' }), fields: [] },
};

const ACTIONS = {
  createTask: { label: 'Create a task', make: (c) => ({ type: 'createTask', department: c.lookups.departments[0]?.key ?? 'dispatch', title: 'New task' }), fields: [
    { name: 'department', label: 'Department', kind: 'select', options: 'departments', required: true },
    { name: 'title', label: 'Title', kind: 'text', required: true },
    { name: 'description', label: 'Description', kind: 'textarea' },
    { name: 'dueInHours', label: 'Due in (hours)', kind: 'number' }] },
  addHold: { label: 'Put the job on hold', make: () => ({ type: 'addHold', holdType: 'permit' }), fields: [
    { name: 'holdType', label: 'Hold type (key)', kind: 'text', required: true },
    { name: 'reason', label: 'Reason', kind: 'text', optional: true },
    { name: 'ownerDepartment', label: 'Owned by', kind: 'select', options: 'departments', none: 'Nobody in particular' },
    { name: 'expectedClearInHours', label: 'Expected to clear in (hours)', kind: 'number' }] },
  clearHolds: { label: 'Clear holds', make: () => ({ type: 'clearHolds' }), fields: [
    { name: 'holdTypes', label: 'Only these hold types (comma separated, blank = all)', kind: 'csv' },
    { name: 'note', label: 'Note', kind: 'text', optional: true }] },
  cancelOpenTasks: { label: 'Cancel open tasks', make: () => ({ type: 'cancelOpenTasks' }), fields: [] },
  send: { label: 'Send to…', make: (c) => ({ type: 'send', target: c.lookups.targets[0]?.key ?? 'target' }), fields: [
    { name: 'target', label: 'Send the job to', kind: 'select', options: 'targets', required: true },
    { name: 'note', label: 'Note', kind: 'text', optional: true }] },
  notify: { label: 'Notify people', make: () => ({ type: 'notify', to: { assignedCrew: true }, message: '{number} {title} is now {stage}' }), custom: 'notify' },
  createChildJobs: { label: 'Create child jobs', make: (c) => ({ type: 'createChildJobs', jobs: [{ key: 'child', jobType: c.lookups.jobTypes[0]?.key ?? 'job', title: 'Child job' }] }), custom: 'children' },
};

const uniqueKey = (base, taken) => { let k = base, i = 2; while (taken.has(k)) k = `${base}_${i++}`; return k; };
const TAG = /^(INPUT|SELECT|TEXTAREA)$/;

/** Columns by distance from the initial stage; same idea as the Overview diagram. */
function autoLayout(def, width = 0) {
  const level = new Map([[def.initialStage, 0]]);
  const queue = [def.initialStage];
  while (queue.length) {
    const cur = queue.shift();
    for (const t of def.transitions) if (t.from?.includes(cur) && !level.has(t.to)) { level.set(t.to, level.get(cur) + 1); queue.push(t.to); }
  }
  const maxLevel = Math.max(0, ...level.values());
  const cols = new Map();
  for (const s of def.stages) {
    const l = level.get(s.key) ?? (s.category === 'done' || s.category === 'cancelled' ? maxLevel : maxLevel + 1);
    if (!cols.has(l)) cols.set(l, []);
    cols.get(l).push(s);
  }
  // Long chains wrap onto new bands of PER_ROW columns, so a typical workflow fits the canvas without scrolling sideways.
  const PER_ROW = Math.max(2, Math.floor(((width || window.innerWidth - 650) - 30 + 110) / (W + 110)));
  const tallest = Math.max(1, ...[...cols.values()].map((list) => list.length));
  const band = tallest * (H + 44) + 50;
  const out = new Map();
  for (const [l, list] of cols) {
    const col = l % PER_ROW, row = Math.floor(l / PER_ROW);
    list.forEach((s, i) => out.set(s.key, { x: 30 + col * (W + 110), y: 40 + row * band + i * (H + 44) }));
  }
  return out;
}

export function createVisualEditor({ host, deps }) {
  const { guardText, actionText, onChange } = deps;
  let model = null, wfKey = '', readOnly = false;
  let sel = null; // { kind: 'stage' | 'transition', obj }
  let pos = new Map();
  let lookups = { departments: [], targets: [], forms: [], jobTypes: [] };
  let problems = [];
  let svgEl = null, edgesG = null, nodesG = null;

  const canvas = el('div', { class: 've-canvas', tabindex: 0, 'aria-label': 'Workflow canvas' });
  const panel = el('aside', { class: 've-panel', 'aria-label': 'Details' });
  const addBtn = el('button', { type: 'button', onclick: () => addStage() }, '+ Add stage');
  const settingsBtn = el('button', { type: 'button', onclick: () => select(null) }, 'Workflow settings');
  const toolbar = el('div', { class: 've-toolbar' }, addBtn, settingsBtn,
    el('span', { class: 'muted small' }, 'Drag stages to move them. Drag from the round handle on a stage’s right edge onto another stage to add a transition.'));
  host.replaceChildren(el('div', { class: 've-main' }, toolbar, canvas), panel);
  host.classList.add('ve');

  // ---- State helpers ----

  const ctx = { get lookups() { return lookups; } };
  const stageByKey = (k) => model.stages.find((s) => s.key === k);
  const stageName = (k) => (k === '*' ? 'any open stage' : stageByKey(k)?.name || k || '(none)');

  function commit() { onChange(JSON.stringify(model, null, 2)); }
  function changed() { commit(); draw(); }

  function savePositions() {
    if (readOnly) return;
    const o = {};
    for (const s of model.stages) if (pos.has(s.key)) o[s.key] = pos.get(s.key);
    try { localStorage.setItem(posKey(wfKey), JSON.stringify(o)); } catch { /* storage full or blocked: positions just reset */ }
  }

  function loadPositions() {
    let stored = {};
    try { stored = JSON.parse(localStorage.getItem(posKey(wfKey)) ?? '{}') || {}; } catch { /* ignore */ }
    const auto = autoLayout(model, canvas.clientWidth);
    pos = new Map();
    for (const s of model.stages) {
      const p = stored[s.key];
      pos.set(s.key, p && Number.isFinite(p.x) && Number.isFinite(p.y) ? { x: p.x, y: p.y } : auto.get(s.key) ?? { x: 30, y: 40 });
    }
  }

  // ---- Problems ----

  const targetOfPath = (path) => {
    const m = path.match(/^\/(stages|transitions)\/(\d+)/);
    if (m) return { kind: m[1] === 'stages' ? 'stage' : 'transition', obj: model[m[1]][Number(m[2])] };
    return /^\/(initialStage|onCreate)/.test(path) ? { kind: 'settings' } : null;
  };

  function setProblems(list) {
    problems = model ? list.map((p) => ({ ...p, target: targetOfPath(p.path) })) : [];
    draw();
    renderProblemBox();
  }

  const probBox = el('div', { class: 've-probs' });
  function renderProblemBox() {
    const here = problems.filter((p) => p.target && (sel ? p.target.obj === sel.obj : p.target.kind === 'settings'));
    probBox.replaceChildren(...here.map((p) => el('div', { class: 'bad small' }, p.message)));
  }

  function selectPath(path) {
    const t = targetOfPath(path);
    if (!t) return false;
    select(t.kind === 'settings' ? null : t);
    return true;
  }

  // ---- Selection ----

  function select(next) {
    sel = next ? { kind: next.kind, obj: next.obj } : null;
    refreshSelection();
    renderPanel();
  }

  function refreshSelection() {
    if (!svgEl) return;
    for (const g of svgEl.querySelectorAll('.node')) g.classList.toggle('selected', sel?.kind === 'stage' && stageByKey(g.dataset.stage) === sel.obj);
    for (const g of svgEl.querySelectorAll('.tedge')) g.classList.toggle('selected', sel?.kind === 'transition' && model.transitions[Number(g.dataset.t)] === sel.obj);
  }

  // ---- Canvas ----

  function geometry() {
    const groups = new Map();
    const list = [];
    model.transitions.forEach((t, ti) => {
      for (const f of t.from ?? []) {
        const id = f === '*' || f === t.to ? null : [f, t.to].sort().join('\u0000');
        const e = { t, ti, from: f, id };
        if (id) { groups.set(id, (groups.get(id) ?? 0) + 1); }
        list.push(e);
      }
    });
    const seen = new Map();
    for (const e of list) if (e.id) { e.n = seen.get(e.id) ?? 0; e.count = groups.get(e.id); seen.set(e.id, e.n + 1); }
    return list;
  }

  const clip = (p, toward) => {
    const cx = p.x + W / 2, cy = p.y + H / 2, dx = toward.x - cx, dy = toward.y - cy;
    if (!dx && !dy) return { x: cx, y: cy };
    const s = Math.min((W / 2) / Math.abs(dx || 1e-9), (H / 2) / Math.abs(dy || 1e-9));
    return { x: cx + dx * s, y: cy + dy * s };
  };

  function drawEdges() {
    edgesG.replaceChildren();
    const anyCount = new Map();
    for (const e of geometry()) {
      const b = pos.get(e.t.to);
      if (!b) continue;
      let d, lx, ly, anyLabel = null;
      if (e.from === '*') {
        const n = anyCount.get(e.t.to) ?? 0;
        anyCount.set(e.t.to, n + 1);
        const y = b.y + H / 2 + (n - 0.5) * 12 * (n ? 1 : 0) + n * 6;
        d = `M${b.x - 62},${y} L${b.x},${y}`;
        lx = b.x - 66; ly = y + 3; anyLabel = 'any';
      } else {
        const a = pos.get(e.from);
        if (!a) continue;
        if (e.from === e.t.to) {
          d = `M${a.x + W * 0.3},${a.y} C${a.x + W * 0.3},${a.y - 46} ${a.x + W * 0.7},${a.y - 46} ${a.x + W * 0.7},${a.y}`;
          lx = a.x + W / 2; ly = a.y - 38;
        } else {
          const ca = { x: a.x + W / 2, y: a.y + H / 2 }, cb = { x: b.x + W / 2, y: b.y + H / 2 };
          const mid = { x: (ca.x + cb.x) / 2, y: (ca.y + cb.y) / 2 };
          const [lo] = [e.from, e.t.to].sort();
          const sign = e.from === lo ? 1 : -1;
          const len = Math.hypot(cb.x - ca.x, cb.y - ca.y) || 1;
          const off = (e.n - (e.count - 1) / 2) * 44 * (e.count > 1 ? 1 : 0);
          const nx = (-(cb.y - ca.y) / len) * sign, ny = ((cb.x - ca.x) / len) * sign;
          const c = { x: mid.x + nx * off * 2, y: mid.y + ny * off * 2 };
          const p0 = clip(a, c), p1 = clip(b, c);
          d = `M${p0.x},${p0.y} Q${c.x},${c.y} ${p1.x},${p1.y}`;
          lx = 0.25 * p0.x + 0.5 * c.x + 0.25 * p1.x; ly = 0.25 * p0.y + 0.5 * c.y + 0.25 * p1.y - 4;
        }
      }
      const bad = problems.some((p) => p.target?.obj === e.t);
      const g = svg('g', { class: `tedge${bad ? ' bad' : ''}`, 'data-t': e.ti });
      g.append(svg('path', { d, class: 'edge', 'marker-end': 'url(#ve-arrow)' }));
      g.append(svg('path', { d, class: 'hit' }));
      const label = anyLabel ?? (e.t.name.length > 28 ? `${e.t.name.slice(0, 27)}…` : e.t.name);
      g.append(svg('text', { x: lx, y: ly, 'text-anchor': anyLabel ? 'end' : 'middle', class: 'edge-label' }, label));
      g.append(svg('title', {}, `${e.t.name} (${e.t.key})`));
      g.addEventListener('click', (ev) => { ev.stopPropagation(); select({ kind: 'transition', obj: e.t }); canvas.focus({ preventScroll: true }); });
      edgesG.append(g);
    }
    refreshSelection();
  }

  function draw() {
    if (!model) return;
    const maxX = Math.max(0, ...[...pos.values()].map((p) => p.x)), maxY = Math.max(0, ...[...pos.values()].map((p) => p.y));
    const width = Math.max(900, maxX + W + 80), height = Math.max(460, maxY + H + 70);
    svgEl = svg('svg', { width, height, viewBox: `0 0 ${width} ${height}`, role: 'group', 'aria-label': 'Workflow editor canvas', class: 've-svg' });
    svgEl.append(svg('defs', {}, svg('marker', { id: 've-arrow', viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' },
      svg('path', { d: 'M0,0 L10,5 L0,10 z', style: 'fill: var(--muted-2)' }))));
    edgesG = svg('g');
    nodesG = svg('g');
    svgEl.append(edgesG, nodesG);
    svgEl.addEventListener('click', () => select(null));

    for (const s of model.stages) {
      const p = pos.get(s.key) ?? { x: 30, y: 40 };
      const bad = problems.some((q) => q.target?.obj === s);
      const g = svg('g', {
        class: `node cat-${s.category}${s.key === model.initialStage ? ' initial' : ''}${bad ? ' bad' : ''}`,
        transform: `translate(${p.x},${p.y})`, 'data-stage': s.key, tabindex: -1,
      });
      g.append(svg('rect', { width: W, height: H, rx: 8 }));
      const name = (s.name ?? '').length > 24 ? `${s.name.slice(0, 23)}…` : s.name ?? '';
      g.append(svg('text', { x: 10, y: 21 }, name));
      g.append(svg('text', { x: 10, y: 38, class: 'dept' }, [s.department ? humanize(s.department) : s.category, s.slaHours ? `SLA ${s.slaHours}h` : ''].filter(Boolean).join(' · ')));
      g.append(svg('title', {}, `${s.name} (${s.key}) · ${s.category}`));
      if (!readOnly) {
        const h = svg('circle', { cx: W, cy: H / 2, r: 7, class: 've-handle' }, svg('title', {}, 'Drag onto another stage to add a transition'));
        h.addEventListener('pointerdown', (e) => startConnect(e, s));
        g.append(h);
      }
      g.addEventListener('pointerdown', (e) => startDrag(e, s, g));
      g.addEventListener('click', (e) => e.stopPropagation());
      nodesG.append(g);
    }
    canvas.replaceChildren(svgEl);
    drawEdges();
  }

  const toLocal = (e) => { const r = svgEl.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };

  function startDrag(e, s, g) {
    if (e.button !== 0) return;
    select({ kind: 'stage', obj: s });
    canvas.focus({ preventScroll: true });
    if (readOnly) return;
    const start = toLocal(e), orig = { ...pos.get(s.key) };
    let moved = false;
    g.setPointerCapture(e.pointerId);
    const move = (ev) => {
      const p = toLocal(ev);
      if (!moved && Math.hypot(p.x - start.x, p.y - start.y) < 4) return;
      moved = true;
      const np = { x: Math.max(0, Math.round(orig.x + p.x - start.x)), y: Math.max(0, Math.round(orig.y + p.y - start.y)) };
      pos.set(s.key, np);
      g.setAttribute('transform', `translate(${np.x},${np.y})`);
      drawEdges();
    };
    const up = () => {
      g.removeEventListener('pointermove', move);
      g.removeEventListener('pointerup', up);
      g.removeEventListener('pointercancel', up);
      if (moved) { savePositions(); draw(); }
    };
    g.addEventListener('pointermove', move);
    g.addEventListener('pointerup', up);
    g.addEventListener('pointercancel', up);
  }

  function startConnect(e, s) {
    e.stopPropagation();
    e.preventDefault();
    const h = e.currentTarget;
    h.setPointerCapture(e.pointerId);
    const a = pos.get(s.key);
    const line = svg('line', { x1: a.x + W, y1: a.y + H / 2, x2: a.x + W, y2: a.y + H / 2, class: 've-rubber' });
    svgEl.append(line);
    const hover = (ev) => document.elementFromPoint(ev.clientX, ev.clientY)?.closest?.('[data-stage]');
    let over = null;
    const move = (ev) => {
      const p = toLocal(ev);
      line.setAttribute('x2', p.x); line.setAttribute('y2', p.y);
      const t = hover(ev);
      if (t !== over) { over?.classList.remove('drop'); over = t; over?.classList.add('drop'); }
    };
    const up = (ev) => {
      h.removeEventListener('pointermove', move);
      h.removeEventListener('pointerup', up);
      h.removeEventListener('pointercancel', up);
      const target = hover(ev);
      over?.classList.remove('drop');
      line.remove();
      if (ev.type === 'pointerup' && target && target.dataset.stage !== s.key) addTransition(s.key, target.dataset.stage);
    };
    h.addEventListener('pointermove', move);
    h.addEventListener('pointerup', up);
    h.addEventListener('pointercancel', up);
  }

  // ---- Model edits ----

  function addStage() {
    if (readOnly || !model) return;
    const key = uniqueKey('new_stage', new Set(model.stages.map((s) => s.key)));
    const stage = { key, name: 'New stage', category: 'active' };
    model.stages.push(stage);
    let p = { x: canvas.scrollLeft + 40, y: canvas.scrollTop + 40 };
    while ([...pos.values()].some((q) => Math.abs(q.x - p.x) < 30 && Math.abs(q.y - p.y) < 30)) p = { x: p.x + 30, y: p.y + 30 };
    pos.set(key, p);
    savePositions();
    commit();
    draw();
    select({ kind: 'stage', obj: stage });
  }

  function addTransition(from, to) {
    if (readOnly) return;
    const key = uniqueKey(`${from}_to_${to}`.replace(/[^a-z0-9_]/g, '_'), new Set(model.transitions.map((t) => t.key)));
    const t = { key, name: `${stageName(from)} → ${stageName(to)}`, from: [from], to, roles: ['admin', 'dispatcher'] };
    model.transitions.push(t);
    commit();
    draw();
    select({ kind: 'transition', obj: t });
  }

  function removeStage(s) {
    if (readOnly) return;
    const touched = model.transitions.filter((t) => t.to === s.key || t.from.includes(s.key));
    const gone = touched.filter((t) => t.to === s.key || t.from.every((f) => f === s.key));
    if (!confirm(`Delete stage “${s.name}”?${gone.length ? `\n\nThese transitions will be removed too: ${gone.map((t) => t.name).join(', ')}.` : ''}${touched.length > gone.length ? '\nIt is also removed as a source from other transitions.' : ''}`)) return;
    model.transitions = model.transitions.filter((t) => !gone.includes(t));
    for (const t of model.transitions) t.from = t.from.filter((f) => f !== s.key);
    model.stages = model.stages.filter((x) => x !== s);
    pos.delete(s.key);
    if (model.initialStage === s.key) model.initialStage = model.stages[0]?.key ?? '';
    savePositions();
    commit();
    sel = null;
    draw();
    renderPanel();
  }

  function removeTransition(t) {
    if (readOnly) return;
    model.transitions = model.transitions.filter((x) => x !== t);
    commit();
    sel = null;
    draw();
    renderPanel();
  }

  function renameStage(s, oldKey, newKey) {
    if (oldKey === newKey) return;
    for (const t of model.transitions) {
      t.from = t.from.map((f) => (f === oldKey ? newKey : f));
      if (t.to === oldKey) t.to = newKey;
    }
    if (model.initialStage === oldKey) model.initialStage = newKey;
    if (pos.has(oldKey)) { pos.set(newKey, pos.get(oldKey)); pos.delete(oldKey); }
    s.key = newKey;
    savePositions();
  }

  function moveBy(s, dx, dy) {
    const p = pos.get(s.key);
    pos.set(s.key, { x: Math.max(0, p.x + dx), y: Math.max(0, p.y + dy) });
    savePositions();
    draw();
  }

  // ---- Form building blocks ----

  const lab = (text, input, hint) => el('label', {}, text, input, hint ? el('span', { class: 'small muted' }, hint) : null);
  const check = (text, checked, onToggle) => {
    const i = el('input', { type: 'checkbox', checked: !!checked });
    i.addEventListener('change', () => onToggle(i.checked));
    return el('label', { class: 'inline ve-check' }, i, text);
  };
  const setProp = (obj, prop, v) => { if (v === undefined || v === '' || (Array.isArray(v) && !v.length)) delete obj[prop]; else obj[prop] = v; };

  function textInput(obj, prop, { after = changed, event = 'input', optional = true, area = false } = {}) {
    const i = area ? el('textarea', { rows: 2 }, obj[prop] ?? '') : el('input', { value: obj[prop] ?? '' });
    i.addEventListener(event, () => { if (optional) setProp(obj, prop, i.value); else obj[prop] = i.value; after(i.value); });
    return i;
  }

  function numInput(obj, prop, { int = false, min, after = changed } = {}) {
    const i = el('input', { type: 'number', value: obj[prop] ?? '', min, step: int ? 1 : 'any' });
    i.addEventListener('input', () => { setProp(obj, prop, i.value === '' ? undefined : Number(i.value)); after(); });
    return i;
  }

  function selectInput(obj, prop, options, { none, after = changed, onValue } = {}) {
    const cur = obj[prop];
    const opts = options.slice();
    if (cur !== undefined && !opts.some(([v]) => v === cur)) opts.push([cur, `${cur} (not set up)`]);
    const i = el('select', {},
      none !== undefined || cur === undefined ? el('option', { value: '' }, none ?? '— choose —') : null,
      ...opts.map(([v, l]) => el('option', { value: v }, l)));
    i.value = cur ?? '';
    i.addEventListener('change', () => { if (onValue) onValue(i.value); else setProp(obj, prop, i.value); after(); });
    return i;
  }

  const checkGroup = (options, current, onChange2) => el('div', { class: 've-checks' }, ...options.map(([v, l]) =>
    check(l, current.includes(v), (on) => {
      const set = new Set(current);
      if (on) set.add(v); else set.delete(v);
      current = options.map(([x]) => x).filter((x) => set.has(x)).concat([...set].filter((x) => !options.some(([o]) => o === x)));
      onChange2(current);
    })));

  const optionList = (name) => {
    if (name === 'departments') return lookups.departments.map((d) => [d.key, d.name]);
    if (name === 'forms') return lookups.forms.map((f) => [f.key, f.name]);
    if (name === 'jobTypes') return lookups.jobTypes.map((j) => [j.key, j.name]);
    if (name === 'targets') return lookups.targets.map((t) => [t.key, t.name || t.key]);
    if (name === 'jobFields') return jobFieldOptions(lookups);
    return name;
  };

  const csv = (v) => (v ?? []).map(String).join(', ');
  const parseCsv = (s) => s.split(',').map((x) => x.trim()).filter(Boolean);
  const parseValue = (x) => (x === 'true' ? true : x === 'false' ? false : x !== '' && !Number.isNaN(Number(x)) ? Number(x) : x);

  function fieldControl(obj, f, after) {
    switch (f.kind) {
      case 'text': return lab(f.label, textInput(obj, f.name, { after, optional: f.optional ?? !f.required }));
      case 'textarea': return lab(f.label, textInput(obj, f.name, { after, area: true }));
      case 'number': return lab(f.label, numInput(obj, f.name, { after }));
      case 'int': return lab(f.label, numInput(obj, f.name, { int: true, min: f.min, after }));
      case 'select': return lab(f.label, selectInput(obj, f.name, optionList(f.options), { none: f.required ? undefined : f.none, after }));
      case 'csv':
      case 'values': {
        const i = el('input', { value: csv(obj[f.name]) });
        i.addEventListener('input', () => { setProp(obj, f.name, f.kind === 'csv' ? parseCsv(i.value) : parseCsv(i.value).map(parseValue)); after(); });
        return lab(f.label, i);
      }
      case 'multi': {
        const opts = optionList(f.options);
        return lab(f.label, opts.length ? checkGroup(opts, obj[f.name] ?? [], (v) => { setProp(obj, f.name, v); after(); }) : el('span', { class: 'small muted' }, 'Nothing to choose from yet.'));
      }
      default: return null;
    }
  }

  function notifyForm(a, after) {
    a.to ??= {};
    const to = a.to;
    const depts = optionList('departments');
    return [
      el('div', { class: 'small muted' }, 'Who to alert'),
      check('The crew booked on the job', to.assignedCrew, (on) => { setProp(to, 'assignedCrew', on || undefined); after(); }),
      depts.length ? lab('Departments', checkGroup(depts, to.departments ?? [], (v) => { setProp(to, 'departments', v); after(); })) : null,
      lab('Roles', checkGroup(ROLE_LIST.map((r) => [r, humanize(r)]), to.roles ?? [], (v) => { setProp(to, 'roles', v); after(); })),
      lab('Message', textInput(a, 'message', { after, area: true, optional: false }), 'You can use {number} {title} {stage} {address} in the message.'),
      check('Urgent', a.urgent, (on) => { setProp(a, 'urgent', on || undefined); after(); }),
      lab('Also send to (optional)', selectInput(a, 'target', optionList('targets'), { none: 'In-app alert only', after }), 'A set-up target such as an SMS or email gateway.'),
    ];
  }

  function childrenForm(a, after, rerender) {
    const rows = a.jobs.map((j, i) => el('div', { class: 've-sub' },
      el('div', { class: 've-sub-head' }, el('strong', {}, j.title || j.key || `Child ${i + 1}`),
        el('button', { type: 'button', class: 'small', title: 'Remove this child job', onclick: () => { a.jobs.splice(i, 1); after(); rerender(); } }, 'Remove')),
      lab('Key', textInput(j, 'key', { after, optional: false })),
      lab('Job type', selectInput(j, 'jobType', optionList('jobTypes'), { after, none: undefined })),
      lab('Title', textInput(j, 'title', { after, optional: false })),
      lab('Starts after (child keys, comma separated)', (() => {
        const inp = el('input', { value: csv(j.dependsOn) });
        inp.addEventListener('input', () => { setProp(j, 'dependsOn', parseCsv(inp.value)); after(); });
        return inp;
      })()),
      lab('Priority', selectInput(j, 'priority', pairs(PRIORITIES), { none: 'Same as the parent', after }))));
    return [...rows, el('button', { type: 'button', onclick: () => { a.jobs.push({ key: uniqueKey('child', new Set(a.jobs.map((x) => x.key))), jobType: lookups.jobTypes[0]?.key ?? 'job', title: 'Child job' }); after(); rerender(); } }, '+ Add child job')];
  }

  /** A reorderable list of guards or actions stored at owner[prop]. */
  function listEditor(owner, prop, kind) {
    const catalog = kind === 'guard' ? GUARDS : ACTIONS;
    const textOf = kind === 'guard' ? guardText : actionText;
    const box = el('div', { class: 've-list' });
    let openIdx = -1;
    const titleOf = (item) => { try { return textOf(item); } catch { return catalog[item.type]?.label ?? item.type; } };
    const render = () => {
      const arr = owner[prop] ?? [];
      const move = (i, d) => { const j = i + d; if (j < 0 || j >= arr.length) return; [arr[i], arr[j]] = [arr[j], arr[i]]; openIdx = j; changed(); render(); };
      const items = arr.map((item, i) => {
        const spec = catalog[item.type];
        const title = el('span', { class: 've-item-title' }, titleOf(item));
        const after = () => { title.textContent = titleOf(item); changed(); };
        const body = el('div', { class: 've-item-body' });
        const fill = () => {
          if (!spec) { body.replaceChildren(el('p', { class: 'small muted' }, 'Unknown type. Edit it in the JSON view.')); return; }
          body.replaceChildren(...(spec.custom === 'notify' ? notifyForm(item, after)
            : spec.custom === 'children' ? childrenForm(item, after, fill)
              : spec.fields.map((f) => fieldControl(item, f, after))));
          if (!body.children.length) body.append(el('p', { class: 'small muted' }, 'No settings.'));
        };
        fill();
        const btn = (label, tip, fn, disabled) => el('button', { type: 'button', class: 'small', title: tip, 'aria-label': tip, disabled, onclick: (e) => { e.preventDefault(); e.stopPropagation(); fn(); } }, label);
        return el('details', { class: 've-item', open: i === openIdx },
          el('summary', {}, title, el('span', { class: 've-item-btns' },
            btn('↑', 'Move up', () => move(i, -1), i === 0), btn('↓', 'Move down', () => move(i, 1), i === arr.length - 1),
            btn('✕', 'Remove', () => { arr.splice(i, 1); if (!arr.length) delete owner[prop]; changed(); render(); }))),
          body);
      });
      const menu = el('select', { 'aria-label': kind === 'guard' ? 'Add a rule' : 'Add a workflow action' },
        el('option', { value: '' }, kind === 'guard' ? '+ Add a rule…' : '+ Add a workflow action…'),
        ...Object.entries(catalog).map(([t, s]) => el('option', { value: t }, s.label)));
      menu.addEventListener('change', () => {
        if (!menu.value) return;
        (owner[prop] ??= []).push(catalog[menu.value].make(ctx));
        openIdx = owner[prop].length - 1;
        changed();
        render();
      });
      box.replaceChildren(...items, items.length ? null : el('p', { class: 'small muted ve-none' }, kind === 'guard' ? 'No rules: anyone allowed by role can do this.' : 'No workflow actions.'), menu);
    };
    render();
    return box;
  }

  // ---- Side panel ----

  function renderPanel() {
    if (!model) { panel.replaceChildren(); return; }
    const body = [];
    if (sel?.kind === 'stage') body.push(...stageForm(sel.obj));
    else if (sel?.kind === 'transition') body.push(...transitionForm(sel.obj));
    else body.push(...settingsForm());
    panel.replaceChildren(el('fieldset', { class: 've-fs', disabled: readOnly }, ...body));
    panel.prepend(probBox);
    renderProblemBox();
  }

  function settingsForm() {
    return [
      el('h3', {}, 'Workflow settings'),
      readOnly ? el('p', { class: 'small muted' }, 'Read-only. Start a draft to change it.') : el('p', { class: 'small muted' }, 'Click a stage or a transition to edit it.'),
      lab('Initial stage', selectInput(model, 'initialStage', model.stages.map((s) => [s.key, s.name || s.key]), { none: undefined })),
      el('h4', {}, 'Workflow actions when a job is created'),
      listEditor(model, 'onCreate', 'action'),
    ];
  }

  function stageForm(s) {
    const oldKeyBox = { k: s.key };
    const keyInput = el('input', { value: s.key });
    keyInput.addEventListener('change', () => {
      const nk = keyInput.value.trim();
      if (model.stages.some((x) => x !== s && x.key === nk)) { keyInput.value = oldKeyBox.k; return; }
      renameStage(s, oldKeyBox.k, nk);
      oldKeyBox.k = nk;
      changed();
    });
    return [
      el('h3', {}, 'Stage'),
      lab('Key', keyInput, 'Lowercase letters, digits and underscores. Renaming updates transitions that use it.'),
      lab('Name', textInput(s, 'name', { optional: false })),
      lab('Category', selectInput(s, 'category', pairs(CATEGORIES), { none: undefined })),
      lab('Department', selectInput(s, 'department', optionList('departments'), { none: 'None' })),
      lab('SLA (hours)', numInput(s, 'slaHours', { min: 0 })),
      lab('Description', textInput(s, 'description', { area: true })),
      check('This is the initial stage', model.initialStage === s.key, (on) => { if (on) { model.initialStage = s.key; changed(); } else renderPanel(); }),
      readOnly ? null : el('button', { type: 'button', class: 've-danger', onclick: () => removeStage(s) }, 'Delete stage'),
    ];
  }

  function transitionForm(t) {
    const stageOptions = model.stages.map((x) => [x.key, x.name || x.key]);
    const anyBox = check('Any open or active stage (*)', t.from.includes('*'), (on) => { t.from = on ? ['*'] : t.from.filter((f) => f !== '*'); changed(); renderPanel(); });
    const fromGroup = t.from.includes('*') ? null : checkGroup(stageOptions, t.from, (v) => { t.from = v; changed(); });
    const roles = ROLE_LIST.concat((t.roles ?? []).filter((r) => !ROLE_LIST.includes(r)));
    return [
      el('h3', {}, 'Transition'),
      lab('Key', textInput(t, 'key', { optional: false })),
      lab('Name', textInput(t, 'name', { optional: false })),
      lab('From', el('div', {}, anyBox, fromGroup)),
      lab('To', selectInput(t, 'to', stageOptions, { none: undefined })),
      lab('Who can do this (none checked = any role)', checkGroup(roles.map((r) => [r, humanize(r)]), t.roles ?? [], (v) => { setProp(t, 'roles', v); changed(); })),
      lab('Description', textInput(t, 'description', { area: true })),
      el('h4', {}, 'Allowed when'),
      listEditor(t, 'guards', 'guard'),
      el('h4', {}, 'Workflow actions'),
      listEditor(t, 'actions', 'action'),
      readOnly ? null : el('button', { type: 'button', class: 've-danger', onclick: () => removeTransition(t) }, 'Delete transition'),
    ];
  }

  // ---- Keyboard ----

  host.addEventListener('keydown', (e) => {
    if (TAG.test(e.target.tagName) || e.target.closest?.('summary') && e.key !== 'Escape') return;
    if (e.key === 'Escape') { if (sel) { select(null); } return; }
    if (readOnly || !sel) return;
    if (e.key === 'Delete') {
      e.preventDefault();
      if (sel.kind === 'stage') removeStage(sel.obj); else removeTransition(sel.obj);
    } else if (sel.kind === 'stage' && e.key.startsWith('Arrow')) {
      e.preventDefault();
      const step = e.shiftKey ? 40 : 10;
      moveBy(sel.obj, e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0, e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0);
      canvas.focus({ preventScroll: true });
    }
  });

  // ---- Public API ----

  return {
    /** Show a definition. Keeps the selection when the same stage or transition key still exists. */
    load(def, { key, readOnly: ro = false } = {}) {
      const prev = sel && { kind: sel.kind, key: sel.obj.key };
      model = def;
      wfKey = key ?? wfKey;
      readOnly = ro;
      for (const k of ['stages', 'transitions']) if (!Array.isArray(model[k])) model[k] = [];
      for (const t of model.transitions) if (!Array.isArray(t.from)) t.from = [];
      host.classList.toggle('readonly', readOnly);
      addBtn.disabled = readOnly;
      problems = [];
      loadPositions();
      const list = prev?.kind === 'stage' ? model.stages : prev?.kind === 'transition' ? model.transitions : [];
      const found = prev && list.find((x) => x.key === prev.key);
      sel = found ? { kind: prev.kind, obj: found } : null;
      draw();
      renderPanel();
    },
    setLookups(l) { lookups = { ...lookups, ...l }; if (model) renderPanel(); },
    setProblems,
    selectPath,
  };
}
