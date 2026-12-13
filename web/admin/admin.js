// Workflow admin: read workflows as diagrams and plain rules, edit drafts, publish, migrate in-flight jobs.
import { createVisualEditor } from './editor.js';
import { createFieldBuilder } from './field-builder.js';
import { formsDirty, showForms } from './forms.js';
import { showCodes } from './codes.js';
import { $, api, describeError, el, fmtDateTime, humanize, startApp, toast } from '/shared/app.js';

const state = {
  workflows: [],
  jobTypes: [],
  key: null,
  versions: [],        // [{version, status, publishedAt}]
  selected: null,      // 'draft' or a version number
  defs: new Map(),     // version number or 'draft' -> workflow row
  validateTimer: null,
  lastDryRun: null,
  savedText: '',       // textarea text as last loaded or saved
  savedName: '',
  mode: 'visual',      // 'visual' | 'json'
  lookups: { departments: [], targets: [], forms: [], jobTypes: [] },
};

// ---------------------------------------------------------------------------
// Plain-language rules
// ---------------------------------------------------------------------------

const scopeText = (s, dflt) => ((s ?? dflt) === 'stage' ? ' in this stage' : '');

export function guardText(g) {
  switch (g.type) {
    case 'requiredFields': return `Job fields filled in: ${g.fields.join(', ')}`;
    case 'requiredInput': return `Asks the person for: ${g.fields.join(', ')}`;
    case 'noOpenHolds': return g.holdTypes ? `No open holds of type ${g.holdTypes.map(humanize).join(', ')}` : 'No open holds';
    case 'tasksComplete': return `All tasks done${scopeText(g.scope, 'stage')}${g.department ? ` for ${humanize(g.department)}` : ''}`;
    case 'fieldIn': return `${g.field} is one of: ${g.values.join(', ')}`;
    case 'hasLocation': return 'Job has a location';
    case 'assignedOrg': return 'Job is assigned to an organization';
    case 'hasAssignment': return 'A crew is booked';
    case 'formSubmitted': return `Form “${humanize(g.form)}” submitted${scopeText(g.scope, 'job')}`;
    case 'attachments': return `At least ${g.min} ${g.kind ? humanize(g.kind) : 'attachment'}${g.min === 1 ? '' : 's'}${g.tag ? ` tagged “${g.tag}”` : ''}${scopeText(g.scope, 'job')}`;
    case 'dependenciesComplete': return 'Every job it depends on is done';
    case 'childrenComplete': return `No child job still open${g.jobTypes ? ` (${g.jobTypes.map(humanize).join(', ')})` : ''}, and at least ${g.min ?? 1} done`;
    case 'usageRecorded': return `At least ${g.min ?? 1} ${g.code ?? (g.kind ? humanize(g.kind) : 'time & material')} entr${(g.min ?? 1) === 1 ? 'y' : 'ies'} recorded`;
    case 'usageReviewed': return 'All time & material entries reviewed';
    default: return JSON.stringify(g);
  }
}

export function actionText(a) {
  switch (a.type) {
    case 'createTask': return `Creates a ${humanize(a.department)} task: “${a.title}”${a.dueInHours ? ` (due in ${a.dueInHours} h)` : ''}`;
    case 'addHold': return `Puts the job on hold: ${humanize(a.holdType)}${a.ownerDepartment ? ` (owned by ${humanize(a.ownerDepartment)})` : ''}`;
    case 'clearHolds': return a.holdTypes ? `Clears holds: ${a.holdTypes.map(humanize).join(', ')}` : 'Clears all holds';
    case 'cancelOpenTasks': return 'Cancels open tasks';
    case 'createChildJobs':
      return `Creates child jobs: ${a.jobs.map((j) => `${j.title} (${humanize(j.jobType)})${j.dependsOn?.length ? ` after ${j.dependsOn.join(' + ')}` : ''}`).join('; ')}`;
    case 'send': {
      const t = state.lookups.targets.find((x) => x.key === a.target);
      return `Sends the job to ${t?.name ?? humanize(a.target)}${a.note ? `: ${a.note}` : ''}`;
    }
    case 'notify': {
      const who = [a.to?.assignedCrew ? 'booked crew' : null, a.to?.departments?.length ? a.to.departments.map(humanize).join(', ') : null, a.to?.roles?.length ? a.to.roles.map(humanize).join(', ') : null].filter(Boolean);
      return `Notifies ${who.join(' + ') || 'nobody yet'}${a.urgent ? ' (urgent)' : ''}: “${a.message ?? ''}”${a.target ? ` and sends it to ${humanize(a.target)}` : ''}`;
    }
    default: return JSON.stringify(a);
  }
}

// ---------------------------------------------------------------------------
// Diagram
// ---------------------------------------------------------------------------

const SVG = 'http://www.w3.org/2000/svg';
const svg = (tag, attrs = {}, ...kids) => {
  const n = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  n.append(...kids);
  return n;
};

/** Columns by shortest distance from the initial stage; stages only reachable via "*" go last. */
function layout(def) {
  const level = new Map([[def.initialStage, 0]]);
  const queue = [def.initialStage];
  while (queue.length) {
    const cur = queue.shift();
    for (const t of def.transitions) {
      if (t.from.includes(cur) && !level.has(t.to)) {
        level.set(t.to, level.get(cur) + 1);
        queue.push(t.to);
      }
    }
  }
  const maxLevel = Math.max(0, ...level.values());
  for (const s of def.stages) if (!level.has(s.key)) level.set(s.key, s.category === 'cancelled' || s.category === 'done' ? maxLevel : maxLevel + 1);
  const columns = new Map();
  for (const s of def.stages) {
    const l = level.get(s.key);
    if (!columns.has(l)) columns.set(l, []);
    columns.get(l).push(s);
  }
  // Terminal stages sit at the bottom of their column.
  for (const col of columns.values()) col.sort((a, b) => Number(['done', 'cancelled'].includes(a.category)) - Number(['done', 'cancelled'].includes(b.category)));
  return { level, columns };
}

function renderDiagram(container, def, { compact = false, onSelect, selected } = {}) {
  container.replaceChildren();
  if (!def?.stages?.length) return;
  const W = compact ? 120 : 160, H = compact ? 38 : 48, GX = compact ? 40 : 150, GY = compact ? 22 : 34, PAD = 20;
  const { level, columns } = layout(def);
  const pos = new Map();
  let maxRows = 0;
  for (const [l, stages] of columns) {
    stages.forEach((s, i) => pos.set(s.key, { x: PAD + l * (W + GX), y: PAD + i * (H + GY) }));
    maxRows = Math.max(maxRows, stages.length);
  }
  const width = PAD * 2 + (Math.max(...columns.keys()) + 1) * (W + GX) - GX;
  const height = PAD * 2 + maxRows * (H + GY) - GY + 50;
  const root = svg('svg', { width, height, viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': 'Workflow diagram' });
  root.append(svg('defs', {}, svg('marker', { id: `arrow-${compact ? 's' : 'l'}`, viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' },
    svg('path', { d: 'M0,0 L10,5 L0,10 z', style: 'fill: var(--muted-2)' }))));

  const edges = svg('g');
  const labels = svg('g');
  const seenPairs = new Map();
  for (const t of def.transitions) {
    for (const f of t.from) {
      if (f === '*' || !pos.has(f) || !pos.has(t.to)) continue;
      const a = pos.get(f), b = pos.get(t.to);
      const pair = `${f}>${t.to}`;
      const n = seenPairs.get(pair) ?? 0;
      seenPairs.set(pair, n + 1);
      const forward = level.get(t.to) > level.get(f);
      let d, lx, ly;
      if (forward) {
        const x1 = a.x + W, y1 = a.y + H / 2 + n * 6, x2 = b.x, y2 = b.y + H / 2 + n * 6;
        const mx = (x1 + x2) / 2;
        d = `M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}`;
        lx = mx; ly = (y1 + y2) / 2 - 4;
      } else {
        const x1 = a.x + W / 2 + 10, y1 = a.y + H, x2 = b.x + W / 2 - 10, y2 = b.y + H;
        const dip = Math.max(y1, y2) + 26 + n * 12 + Math.abs(x1 - x2) * 0.08;
        d = `M${x1},${y1} C${x1},${dip} ${x2},${dip} ${x2},${y2}`;
        lx = (x1 + x2) / 2; ly = dip - 4;
      }
      edges.append(svg('path', { d, class: `edge${forward ? '' : ' back'}`, 'marker-end': `url(#arrow-${compact ? 's' : 'l'})` }, svg('title', {}, `${t.name} (${t.key})`)));
      const text = forward && t.name.length > 26 ? `${t.name.slice(0, 25)}…` : t.name;
      labels.append(svg('text', { x: lx, y: ly, 'text-anchor': 'middle', class: 'edge-label' }, text));
    }
  }
  root.append(edges);

  for (const s of def.stages) {
    const p = pos.get(s.key);
    const g = svg('g', {
      class: `node cat-${s.category}${s.key === def.initialStage ? ' initial' : ''}${selected === s.key ? ' selected' : ''}`,
      transform: `translate(${p.x},${p.y})`, tabindex: 0,
    });
    g.append(svg('rect', { width: W, height: H, rx: 8 }));
    const name = s.name.length > (compact ? 16 : 22) ? `${s.name.slice(0, compact ? 15 : 21)}…` : s.name;
    g.append(svg('text', { x: 10, y: compact ? 16 : 20 }, name));
    g.append(svg('text', { x: 10, y: compact ? 30 : 37, class: 'dept' }, [s.department ? humanize(s.department) : s.category, s.slaHours ? `SLA ${s.slaHours}h` : ''].filter(Boolean).join(' · ')));
    g.append(svg('title', {}, `${s.name} (${s.key}) · ${s.category}${s.department ? ` · ${s.department}` : ''}`));
    if (onSelect) {
      g.addEventListener('click', () => onSelect(s.key));
      g.addEventListener('keydown', (e) => { if (e.key === 'Enter') onSelect(s.key); });
    }
    root.append(g);
  }
  root.append(labels);
  container.append(root);
}

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------

async function loadLists() {
  const [wfs, jts] = await Promise.all([api('GET', '/workflows'), api('GET', '/job-types')]);
  state.workflows = wfs.data.items;
  state.jobTypes = jts.data.items;
  state.lookups.jobTypes = state.jobTypes;
  visual.setLookups({ jobTypes: state.jobTypes });
  renderLists();
}

/** Job types that use a workflow, shown only where they add something the workflow name doesn't already say. */
function jobTypesNote(w) {
  const names = state.jobTypes.filter((jt) => jt.workflowKey === w.key).map((jt) => jt.name);
  if (!names.length) return 'No job type uses this';
  const norm = (x) => x.toLowerCase().replace(/[^a-z0-9]/g, '');
  return names.length === 1 && norm(names[0]).startsWith(norm(w.name)) ? '' : `Used for ${names.join(', ')}`;
}

/** 'published' | 'retired' | 'draft-only': where a workflow stands as a whole. */
function lifecycle(w) {
  if (w.versions.some((v) => v.status === 'published')) return 'published';
  if (w.versions.some((v) => v.status === 'retired')) return 'retired';
  return 'draft-only';
}

function renderLists() {
  if (!state.workflows.length) {
    $('#workflows').replaceChildren(el('li', { class: 'muted small' }, 'No workflows yet. Create one with + New.'));
    return;
  }
  $('#workflows').replaceChildren(...state.workflows.map((w) => {
    const published = w.versions.filter((v) => v.status === 'published');
    const hasDraft = w.versions.some((v) => v.status === 'draft');
    const stage = lifecycle(w);
    const note = stage === 'retired' ? '' : jobTypesNote(w);
    const status = stage === 'retired' ? 'retired' : `${published.length ? `v${published.at(-1).version}` : 'not published yet'}${hasDraft ? ' · draft' : ''}`;
    return el('li', {}, el('button', {
      type: 'button', 'aria-current': String(w.key === state.key), onclick: () => openWorkflow(w.key),
    }, w.name,
    el('span', { class: `meta${stage === 'retired' ? ' retired' : ''}` }, status),
    note ? el('span', { class: 'meta' }, note) : null));
  }));
}

async function getVersion(v) {
  if (state.defs.has(v)) return state.defs.get(v);
  const row = v === 'draft'
    ? (await api('GET', `/workflows/${state.key}/draft`)).data
    : (await api('GET', `/workflows/${state.key}/versions/${v}`)).data;
  state.defs.set(v, row);
  return row;
}

async function selectWorkflow(key, prefer) {
  state.key = key;
  state.defs.clear();
  state.lastDryRun = null;
  const wf = state.workflows.find((w) => w.key === key);
  state.versions = wf.versions;
  const published = wf.versions.filter((v) => v.status !== 'draft'); // published or retired: both can be viewed
  const hasDraft = wf.versions.some((v) => v.status === 'draft');
  // The draft lives in the Edit draft tab; the Version list only offers it when nothing is published yet.
  if (prefer === 'draft' && published.length) prefer = undefined;
  state.selected = prefer ?? published.at(-1)?.version ?? (hasDraft ? 'draft' : null);
  renderLifecycle(wf);
  if (state.lookups.departments.length) visual.setLookups({ ...state.lookups, jobTypes: state.jobTypes, workflowKey: key });
  renderLists();
  $('#empty').hidden = true;
  $('#detail').hidden = false;
  $('#wf-title').textContent = wf.name;
  $('#wf-sub').textContent = key; // job types are already shown under the name in the list
  $('#version').replaceChildren(
    ...published.map((v) => el('option', { value: v.version, selected: v.version === state.selected }, `v${v.version} · ${v.status === 'retired' ? 'retired' : `published ${fmtDateTime(v.publishedAt)}`}`)),
    ...(hasDraft && !published.length ? [el('option', { value: 'draft', selected: state.selected === 'draft' }, 'Draft (unpublished)')] : []),
  );
  await renderSelected();
  await renderJobs();
  renderJobTypes();
}

// ---------------------------------------------------------------------------
// Adding and removing workflows and job types
// ---------------------------------------------------------------------------

function renderLifecycle(wf) {
  const stage = lifecycle(wf);
  const pill = $('#wf-status');
  pill.hidden = stage === 'published';
  pill.className = `status-pill ${stage}`;
  pill.textContent = stage === 'retired' ? 'Retired: no new jobs' : 'Not published yet';
  $('#retire-wf').hidden = stage !== 'published';
  $('#restore-wf').hidden = stage !== 'retired';
}

async function afterChange(key, prefer) {
  await loadLists();
  if (key && state.workflows.some((w) => w.key === key)) await selectWorkflow(key, prefer);
  else {
    state.key = null;
    $('#detail').hidden = true;
    $('#empty').hidden = false;
    renderLists();
  }
}

/** A minimal working workflow: new → in progress → done, plus cancel from anywhere. */
const BLANK = () => ({
  initialStage: 'new',
  stages: [
    { key: 'new', name: 'New', category: 'open' },
    { key: 'in_progress', name: 'In progress', category: 'active' },
    { key: 'done', name: 'Done', category: 'done' },
    { key: 'cancelled', name: 'Cancelled', category: 'cancelled' },
  ],
  transitions: [
    { key: 'start', name: 'Start work', from: ['new'], to: 'in_progress' },
    { key: 'complete', name: 'Complete', from: ['in_progress'], to: 'done' },
    { key: 'cancel', name: 'Cancel', from: ['*'], to: 'cancelled', guards: [{ type: 'requiredInput', fields: ['cancel_reason'] }] },
  ],
});

const keyFrom = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').replace(/^(\d)/, 'w_$1').slice(0, 60);

function newWorkflow() {
  if (!confirmLeave()) return;
  const dialog = $('#new-wf-dialog');
  const form = $('#new-wf-form');
  form.reset();
  $('#new-wf-error').textContent = '';
  form.from.replaceChildren(el('option', { value: '' }, 'Blank: New → In progress → Done'),
    ...state.workflows.map((w) => el('option', { value: w.key }, `Copy of ${w.name}`)));
  let keyEdited = false;
  form.key.oninput = () => { keyEdited = true; };
  form.name.oninput = () => { if (!keyEdited) form.key.value = keyFrom(form.name.value); };
  form.onsubmit = async (e) => {
    if (e.submitter?.value !== 'ok') return;
    e.preventDefault();
    const key = form.key.value.trim();
    if (state.workflows.some((w) => w.key === key)) { $('#new-wf-error').textContent = `A workflow with key '${key}' already exists.`; return; }
    try {
      let definition = BLANK();
      if (form.from.value) {
        const src = state.workflows.find((w) => w.key === form.from.value);
        const v = src.versions.filter((x) => x.status !== 'draft').at(-1);
        const row = v ? (await api('GET', `/workflows/${src.key}/versions/${v.version}`)).data : (await api('GET', `/workflows/${src.key}/draft`)).data;
        definition = row.definition;
      }
      await api('PUT', `/workflows/${key}/draft`, { name: form.name.value.trim(), definition });
      dialog.close();
      toast(`Created a draft of ${form.name.value.trim()}. Publish it to use it.`);
      await afterChange(key, 'draft');
      switchTab('edit');
    } catch (err) {
      $('#new-wf-error').textContent = describeError(err);
    }
  };
  dialog.showModal();
}

async function retireWorkflow() {
  const wf = state.workflows.find((w) => w.key === state.key);
  const types = state.jobTypes.filter((t) => t.workflowKey === wf.key && t.active).map((t) => t.name);
  const msg = `Retire ${wf.name}? No new jobs can start on it. Jobs already running carry on to the end.`
    + (types.length ? `\n\nThese job types will be switched off: ${types.join(', ')}.` : '') + '\n\nYou can restore it later.';
  if (!confirm(msg)) return;
  try {
    const { data } = await api('POST', `/workflows/${wf.key}/retire`);
    toast(`${wf.name} retired${data.openJobs ? `; ${data.openJobs} running job(s) carry on` : ''}`);
    await afterChange(wf.key);
  } catch (err) {
    toast(describeError(err), 'err');
  }
}

async function restoreWorkflow() {
  const wf = state.workflows.find((w) => w.key === state.key);
  try {
    await api('POST', `/workflows/${wf.key}/restore`);
    const off = state.jobTypes.filter((t) => t.workflowKey === wf.key && !t.active).length;
    toast(`${wf.name} restored.${off ? ' Its job types are still switched off: turn them on in the Job types tab.' : ''}`, off ? 'warn' : '');
    await afterChange(wf.key);
    if (off) switchTab('types');
  } catch (err) {
    toast(describeError(err), 'err');
  }
}

async function deleteWorkflow() {
  const wf = state.workflows.find((w) => w.key === state.key);
  if (!confirm(`Delete ${wf.name} and all its versions? This can't be undone.`)) return;
  try {
    await api('DELETE', `/workflows/${wf.key}`);
    toast(`${wf.name} deleted`);
    state.savedText = $('#draft-json').value; // nothing left to lose
    await afterChange(null);
  } catch (err) {
    toast(describeError(err), 'err');
  }
}

function renderJobTypes() {
  const mine = state.jobTypes.filter((t) => t.workflowKey === state.key);
  $('#types-count').textContent = mine.length ? `(${mine.length})` : '';
  const retired = lifecycle(state.workflows.find((w) => w.key === state.key)) !== 'published';
  $('#add-job-type').disabled = retired;
  $('#add-job-type').title = retired ? 'Publish or restore this workflow before adding job types to it' : '';
  $('#job-types-table').replaceChildren(...(mine.length ? mine.map((t) => el('tr', {},
    el('td', {}, el('strong', {}, t.name), el('div', { class: 'muted small' }, [t.key, t.description].filter(Boolean).join(' · '))),
    el('td', {}, humanize(t.defaultPriority)),
    el('td', {}, t.active ? 'In use' : el('span', { class: 'bad' }, 'Switched off')),
    el('td', { class: 'row-actions' },
      el('button', { type: 'button', class: 'small', onclick: () => editJobType(t) }, 'Edit'),
      el('button', { type: 'button', class: 'small', disabled: !t.active && retired, onclick: () => setJobTypeActive(t, !t.active) }, t.active ? 'Switch off' : 'Switch on'),
      el('button', { type: 'button', class: 'small danger', onclick: () => deleteJobType(t) }, 'Delete')),
  )) : [el('tr', {}, el('td', { colspan: 4, class: 'muted' }, 'No job type uses this workflow yet, so no jobs can be created on it. Add one below.'))]));
}

function editJobType(t = null) {
  const dialog = $('#jt-dialog');
  const form = $('#jt-form');
  form.reset();
  $('#jt-error').textContent = '';
  $('#jt-title').textContent = t ? `Edit ${t.name}` : 'Add job type';
  form.workflowKey.replaceChildren(...state.workflows.filter((w) => lifecycle(w) === 'published' || w.key === t?.workflowKey)
    .map((w) => el('option', { value: w.key, selected: w.key === (t?.workflowKey ?? state.key) }, w.name)));
  form.name.value = t?.name ?? '';
  form.key.value = t?.key ?? '';
  form.key.readOnly = !!t;
  form.description.value = t?.description ?? '';
  form.defaultPriority.value = t?.defaultPriority ?? 'normal';
  // Job-type fields have no ui hints, so labels go in each property's title (fields.js reads it).
  const builder = createFieldBuilder({ labels: 'title', schema: t?.customFieldSchema ?? { type: 'object' } });
  $('#jt-fields').replaceChildren(builder.root);
  let keyEdited = !!t;
  form.key.oninput = () => { keyEdited = true; };
  form.name.oninput = () => { if (!keyEdited) form.key.value = keyFrom(form.name.value); };
  form.onsubmit = async (e) => {
    if (e.submitter?.value !== 'ok') return;
    e.preventDefault();
    let schema;
    try { schema = builder.getValue().schema; } catch (err) { $('#jt-error').textContent = `Job fields: ${err.message}`; return; }
    const body = { name: form.name.value.trim(), description: form.description.value.trim() || undefined, workflowKey: form.workflowKey.value, defaultPriority: form.defaultPriority.value, customFieldSchema: schema };
    try {
      if (t) await api('PATCH', `/job-types/${t.key}`, body);
      else await api('POST', '/job-types', { key: form.key.value.trim(), ...body });
      dialog.close();
      toast(t ? `${body.name} saved` : `${body.name} added: dispatch can now create these jobs`);
      await afterChange(state.key);
      switchTab('types');
    } catch (err) {
      $('#jt-error').textContent = describeError(err);
    }
  };
  dialog.showModal();
}

async function setJobTypeActive(t, active) {
  if (!active && !confirm(`Switch off ${t.name}? No new ${t.name} jobs can be created. Jobs already open carry on.`)) return;
  try {
    await api('PATCH', `/job-types/${t.key}`, { active });
    toast(`${t.name} switched ${active ? 'on' : 'off'}`);
    await afterChange(state.key);
    switchTab('types');
  } catch (err) {
    toast(describeError(err), 'err');
  }
}

async function deleteJobType(t) {
  if (!confirm(`Delete the job type ${t.name}? This can't be undone.`)) return;
  try {
    await api('DELETE', `/job-types/${t.key}`);
    toast(`${t.name} deleted`);
    await afterChange(state.key);
    switchTab('types');
  } catch (err) {
    toast(describeError(err), 'err');
  }
}

async function renderSelected() {
  const row = await getVersion(state.selected);
  renderOverview(row.definition);
  await renderEditor();
}

// ---------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------

function renderOverview(def, selectedStage = null) {
  renderDiagram($('#diagram'), def, { selected: selectedStage, onSelect: (k) => renderOverview(def, k) });
  const stageName = (k) => (k === '*' ? 'any open stage' : def.stages.find((s) => s.key === k)?.name ?? k);
  const rules = def.transitions.map((t) => el('article', { class: `rule${selectedStage && (t.from.includes(selectedStage) || t.to === selectedStage) ? ' highlight' : ''}`, dataset: { key: t.key } },
    el('header', {},
      el('h4', {}, t.name),
      el('span', { class: 'path' }, `${t.from.map(stageName).join(', ')} → ${stageName(t.to)} · ${t.roles ? t.roles.map(humanize).join(', ') : 'any role'}`),
    ),
    t.guards?.length ? [el('div', { class: 'label' }, 'Allowed when'), el('ul', {}, t.guards.map((g) => el('li', {}, guardText(g))))] : null,
    t.actions?.length ? [el('div', { class: 'label' }, 'Then'), el('ul', {}, t.actions.map((a) => el('li', {}, actionText(a))))] : null,
  ));
  if (def.onCreate?.length) {
    rules.unshift(el('article', { class: 'rule' }, el('header', {}, el('h4', {}, 'When a job is created')), el('ul', {}, def.onCreate.map((a) => el('li', {}, actionText(a))))));
  }
  $('#rules').replaceChildren(...rules);
  if (selectedStage) $('#rules .rule.highlight')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

// ---------------------------------------------------------------------------
// Draft editor
// ---------------------------------------------------------------------------

const visual = createVisualEditor({
  host: $('#visual'),
  deps: {
    guardText, actionText,
    onChange(text) { $('#draft-json').value = text; validateSoon(); updateDirty(); },
  },
});

async function loadLookups() {
  const get = async (path) => { try { return (await api('GET', path)).data.items; } catch { return []; } };
  const [departments, targets, forms] = await Promise.all([get('/departments'), get('/action-targets'), get('/form-templates')]);
  state.lookups = { departments, targets, forms, jobTypes: state.jobTypes, workflowKey: state.key };
  visual.setLookups(state.lookups);
}

function setMode(mode) {
  const ta = $('#draft-json');
  if (mode === 'visual') {
    let def;
    try { def = JSON.parse(ta.value); } catch (err) {
      toast(`Fix the JSON first (${err.message}); the visual editor needs valid JSON.`, 'err');
      mode = 'json';
    }
    if (def) {
      if (typeof def !== 'object' || def === null || Array.isArray(def)) { toast('The definition must be a JSON object.', 'err'); mode = 'json'; }
      else visual.load(def, { key: state.key, readOnly: ta.readOnly });
    }
  }
  state.mode = mode;
  $('#mode-visual').setAttribute('aria-pressed', String(mode === 'visual'));
  $('#mode-json').setAttribute('aria-pressed', String(mode === 'json'));
  $('#visual').hidden = mode !== 'visual';
  $('#json-wrap').hidden = mode !== 'json';
  $('#preview-wrap').hidden = mode !== 'json';
  $('#edit-grid').classList.toggle('visual-mode', mode === 'visual');
  if (mode === 'visual') validateSoon(0);
}

async function renderEditor() {
  const hasDraft = state.versions.some((v) => v.status === 'draft');
  const draft = hasDraft ? await getVersion('draft') : null;
  const shown = draft ?? (await getVersion(state.selected));
  $('#draft-name').value = shown.name;
  $('#draft-json').value = JSON.stringify(shown.definition, null, 2);
  state.savedText = $('#draft-json').value;
  state.savedName = $('#draft-name').value;
  updateDirty();
  $('#draft-json').readOnly = !draft;
  $('#draft-name').readOnly = !draft;
  $('#start-draft').hidden = !!draft;
  $('#save-draft').hidden = !draft;
  $('#discard-draft').hidden = !draft;
  $('#publish').hidden = !draft;
  $('#publish').disabled = false;
  setMode(state.mode);
  if (!draft) {
    $('#problems').replaceChildren(el('p', { class: 'muted' }, `Showing v${shown.version} (read-only). Start a draft to change it.`));
    renderDiagram($('#draft-diagram'), shown.definition, { compact: true });
    visual.setProblems([]);
  } else {
    validateSoon(0);
  }
}

function validateSoon(delay = 350) {
  clearTimeout(state.validateTimer);
  state.validateTimer = setTimeout(validateDraft, delay);
}

async function validateDraft() {
  let def;
  try {
    def = JSON.parse($('#draft-json').value);
  } catch (err) {
    const at = jsonErrorAt($('#draft-json').value, err);
    $('#problems').replaceChildren(el('button', {
      type: 'button', class: 'bad link', title: 'Jump to the error',
      onclick: () => at && selectRange(at.pos, at.pos + 1),
    }, 'Not valid JSON', at ? ` at line ${at.line}, column ${at.col}` : '', `: ${err.message}`));
    $('#publish').disabled = true;
    return;
  }
  try { renderDiagram($('#draft-diagram'), def, { compact: true }); } catch { /* shape too broken to draw */ }
  try {
    const { data } = await api('POST', '/workflows/validate', { definition: def });
    $('#problems').replaceChildren(...(data.valid
      ? [el('div', { class: 'ok' }, '✓ Definition is valid')]
      : data.problems.map((p) => el('button', {
        type: 'button', class: 'bad link', title: 'Jump to this in the definition',
        onclick: () => { if (state.mode === 'visual' && visual.selectPath(p.path)) return; if (state.mode === 'visual') setMode('json'); jumpToPath(p.path); },
      }, el('code', {}, p.path), ' ', p.message))));
    $('#publish').disabled = !data.valid;
    visual.setProblems(data.valid ? [] : data.problems);
  } catch (err) {
    $('#problems').replaceChildren(el('div', { class: 'bad' }, describeError(err)));
  }
}

// ---- Unsaved changes ----

function isDirty() {
  const ta = $('#draft-json');
  return !!ta && !ta.readOnly && !$('#detail').hidden && ta.value !== state.savedText;
}

function updateDirty() {
  $('#dirty-note').hidden = !isDirty();
}

function confirmLeave() {
  return !isDirty() || confirm('You have unsaved changes to the draft. Leave and lose them?');
}

async function openWorkflow(key) {
  if (!confirmLeave()) return;
  await selectWorkflow(key);
}

// ---- Locating things in the JSON text ----

/** Parse JSON text into a tree that remembers offsets (only called on text JSON.parse already accepted). */
function indexJson(text) {
  let i = 0;
  const ws = () => { while (i < text.length && /\s/.test(text[i])) i++; };
  const str = () => {
    const s = i;
    i++;
    while (text[i] !== '"') { if (text[i] === '\\') i++; i++; }
    i++;
    return JSON.parse(text.slice(s, i));
  };
  const val = () => {
    ws();
    const start = i;
    if (text[i] === '{') {
      i++;
      const members = new Map();
      ws();
      if (text[i] === '}') { i++; return { kind: 'object', start, end: i, members }; }
      for (;;) {
        ws();
        const ks = i, key = str(), ke = i;
        ws(); i++;
        members.set(key, { ks, ke, v: val() });
        ws();
        if (text[i] === ',') { i++; continue; }
        i++;
        break;
      }
      return { kind: 'object', start, end: i, members };
    }
    if (text[i] === '[') {
      i++;
      const items = [];
      ws();
      if (text[i] === ']') { i++; return { kind: 'array', start, end: i, items }; }
      for (;;) {
        items.push(val());
        ws();
        if (text[i] === ',') { i++; continue; }
        i++;
        break;
      }
      return { kind: 'array', start, end: i, items };
    }
    if (text[i] === '"') { str(); return { kind: 'scalar', start, end: i }; }
    while (i < text.length && !/[,\]}\s]/.test(text[i])) i++;
    return { kind: 'scalar', start, end: i };
  };
  return val();
}

/** Text range for a JSON pointer such as /stages/2/key; falls back to the nearest ancestor that exists. */
function locatePath(text, path) {
  let node;
  try { node = indexJson(text); } catch { return null; }
  let range = { start: node.start, end: Math.min(node.end, node.start + 1) };
  const segs = path.split('/').slice(1).filter((s) => s !== '').map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'));
  for (const seg of segs) {
    let next, member;
    if (node.kind === 'object') { member = node.members.get(seg); next = member?.v; }
    else if (node.kind === 'array') next = node.items[Number(seg)];
    if (!next) break;
    node = next;
    if (next.kind === 'scalar') range = { start: next.start, end: next.end };
    else if (member) range = { start: member.ks, end: member.ke };
    else range = { start: next.start, end: next.start + 1 };
  }
  return range;
}

function selectRange(start, end) {
  const ta = $('#draft-json');
  switchTab('edit');
  ta.focus();
  ta.setSelectionRange(start, end);
  const line = ta.value.slice(0, start).split('\n').length - 1;
  const lh = parseFloat(getComputedStyle(ta).lineHeight) || 17;
  ta.scrollTop = Math.max(0, (line - 4) * lh);
}

function jumpToPath(path) {
  const r = locatePath($('#draft-json').value, path);
  if (r) selectRange(r.start, r.end);
}

/** Line and column of a JSON.parse failure, across browsers' message formats. */
function jsonErrorAt(text, err) {
  const msg = String(err.message);
  let pos = null;
  const p = msg.match(/position (\d+)/);
  if (p) pos = Number(p[1]);
  else {
    const lc = msg.match(/line (\d+) column (\d+)/);
    if (lc) {
      const lines = text.split('\n');
      pos = lines.slice(0, Number(lc[1]) - 1).reduce((n, l) => n + l.length + 1, 0) + Number(lc[2]) - 1;
    }
  }
  if (pos == null) return null;
  pos = Math.min(pos, Math.max(0, text.length - 1));
  const before = text.slice(0, pos).split('\n');
  return { pos, line: before.length, col: before.at(-1).length + 1 };
}

// ---- Diff against published ----

const canon = (v) => JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));

function diffList(before = [], after = []) {
  const a = new Map(before.map((x) => [x.key, x])), b = new Map(after.map((x) => [x.key, x]));
  const out = { added: [], removed: [], changed: [] };
  for (const [k, x] of b) {
    if (!a.has(k)) out.added.push({ key: k, name: x.name });
    else if (canon(a.get(k)) !== canon(x)) {
      const old = a.get(k);
      const fields = [...new Set([...Object.keys(old), ...Object.keys(x)])].filter((f) => canon(old[f]) !== canon(x[f]));
      out.changed.push({ key: k, name: x.name, fields });
    }
  }
  for (const [k, x] of a) if (!b.has(k)) out.removed.push({ key: k, name: x.name });
  return out;
}

function diffDefinitions(base, draft) {
  if (!base) return null;
  const topChanged = [];
  if (base.initialStage !== draft.initialStage) topChanged.push(`Initial stage: ${base.initialStage} → ${draft.initialStage}`);
  if (canon(base.onCreate ?? []) !== canon(draft.onCreate ?? [])) topChanged.push('"When a job is created" actions changed');
  return { stages: diffList(base.stages, draft.stages), transitions: diffList(base.transitions, draft.transitions), topChanged };
}

function renderDiff(diff, latest) {
  if (!diff) return [el('p', { class: 'muted' }, 'This is the first published version, so there is nothing to compare against.')];
  const section = (title, d) => {
    const rows = [
      ...d.added.map((x) => el('li', { class: 'diff-add' }, `Added: ${x.name} `, el('code', {}, x.key))),
      ...d.removed.map((x) => el('li', { class: 'diff-del' }, `Removed: ${x.name} `, el('code', {}, x.key))),
      ...d.changed.map((x) => el('li', { class: 'diff-chg' }, `Changed: ${x.name} `, el('code', {}, x.key), ` (${x.fields.join(', ')})`)),
    ];
    return el('div', {}, el('h4', {}, title), rows.length ? el('ul', {}, rows) : el('p', { class: 'muted small' }, 'No changes.'));
  };
  const extra = diff.topChanged.length ? el('div', {}, el('h4', {}, 'Other'), el('ul', {}, diff.topChanged.map((t) => el('li', { class: 'diff-chg' }, t)))) : null;
  return [el('p', { class: 'muted small' }, `Compared with published v${latest}.`), section('Stages', diff.stages), section('Transitions', diff.transitions), extra];
}

function confirmPublish(diff, latest) {
  const dlg = $('#publish-dialog');
  $('#publish-diff').replaceChildren(...renderDiff(diff, latest));
  return new Promise((resolve) => {
    dlg.returnValue = '';
    dlg.addEventListener('close', () => resolve(dlg.returnValue === 'publish'), { once: true });
    dlg.showModal();
  });
}

async function startDraft() {
  const base = await getVersion(state.selected);
  try {
    await api('PUT', `/workflows/${state.key}/draft`, { name: base.name, definition: base.definition });
    toast(`Draft started from v${base.version}`);
    await reload('draft');
    switchTab('edit');
  } catch (err) {
    toast(describeError(err), 'err');
  }
}

async function saveDraft({ quiet = false } = {}) {
  let definition;
  try {
    definition = JSON.parse($('#draft-json').value);
  } catch (err) {
    toast(`Not valid JSON: ${err.message}`, 'err');
    return false;
  }
  try {
    await api('PUT', `/workflows/${state.key}/draft`, { name: $('#draft-name').value.trim(), definition });
    state.defs.delete('draft');
    state.savedText = $('#draft-json').value;
    state.savedName = $('#draft-name').value;
    updateDirty();
    if (!quiet) toast('Draft saved');
    return true;
  } catch (err) {
    toast(describeError(err), 'err');
    return false;
  }
}

async function publish() {
  let draftDef;
  try {
    draftDef = JSON.parse($('#draft-json').value);
  } catch (err) {
    toast(`Not valid JSON: ${err.message}`, 'err');
    return;
  }
  let base = null;
  const latest = state.versions.filter((v) => v.status === 'published').at(-1)?.version;
  try {
    if (latest != null) base = (await getVersion(latest)).definition;
  } catch (err) {
    toast(describeError(err), 'err');
    return;
  }
  if (!(await confirmPublish(diffDefinitions(base, draftDef), latest))) return;
  if (!(await saveDraft({ quiet: true }))) return;
  try {
    const { data } = await api('POST', `/workflows/${state.key}/draft/publish`);
    toast(`Published v${data.version}`);
    await reload(data.version);
    switchTab('overview');
  } catch (err) {
    toast(describeError(err), 'err');
  }
}

async function discardDraft() {
  if (!confirm('Discard the draft? Unsaved and saved draft changes are lost.')) return;
  try {
    await api('DELETE', `/workflows/${state.key}/draft`);
    toast('Draft discarded');
    await reload();
  } catch (err) {
    toast(describeError(err), 'err');
  }
}

async function reload(prefer) {
  await loadLists();
  await selectWorkflow(state.key, prefer);
}

// ---------------------------------------------------------------------------
// In-flight jobs & migration
// ---------------------------------------------------------------------------

async function renderJobs() {
  const { data } = await api('GET', `/workflows/${state.key}/jobs`);
  const published = state.versions.filter((v) => v.status === 'published').map((v) => v.version);
  const latest = published.at(-1);
  $('#jobs-by-version').replaceChildren(...(data.items.length
    ? data.items.map((v) => el('tr', {},
      el('td', {}, `v${v.version}${v.version === latest ? ' (latest)' : ''}`),
      el('td', {}, v.openJobs),
      el('td', {}, Object.entries(v.stages).map(([s, n]) => `${humanize(s)}: ${n}`).join(' · ')),
    ))
    : [el('tr', {}, el('td', { colspan: 3, class: 'muted' }, 'No open or active jobs use this workflow.'))]));

  const form = $('#migrate-form');
  const older = data.items.filter((v) => v.version !== latest);
  form.hidden = !older.length || published.length < 2;
  if (form.hidden) return;
  form.from.replaceChildren(...older.map((v) => el('option', { value: v.version }, `v${v.version} (${v.openJobs} jobs)`)));
  form.to.replaceChildren(...published.slice().reverse().map((v) => el('option', { value: v }, `v${v}`)));
  form.from.onchange = form.to.onchange = () => renderStageMap(data.items);
  await renderStageMap(data.items);
}

async function renderStageMap(jobCounts) {
  const form = $('#migrate-form');
  state.lastDryRun = null;
  $('#apply-migration').disabled = true;
  $('#migration-result').replaceChildren();
  const from = Number(form.from.value), to = Number(form.to.value);
  const toDef = (await getVersion(to)).definition;
  const fromStages = Object.keys(jobCounts.find((v) => v.version === from)?.stages ?? {});
  const targetStages = toDef.stages.filter((s) => s.category === 'open' || s.category === 'active');
  const rows = fromStages.map((s) => {
    const same = toDef.stages.some((t) => t.key === s);
    return el('div', { class: 'map-row' },
      el('span', {}, humanize(s)),
      el('span', { class: 'muted' }, '→'),
      el('select', { name: `map:${s}` },
        el('option', { value: '' }, same ? `${humanize(s)} (same key)` : '— choose a stage —'),
        ...targetStages.filter((t) => t.key !== s).map((t) => el('option', { value: t.key }, t.name))),
    );
  });
  $('#stage-map').replaceChildren(el('div', { class: 'muted small' }, `Stages with jobs on v${from}, and where they go in v${to}:`), ...rows);
}

async function runMigration(dryRun) {
  const form = $('#migrate-form');
  const stageMap = {};
  for (const sel of form.querySelectorAll('select[name^="map:"]')) if (sel.value) stageMap[sel.name.slice(4)] = sel.value;
  const body = { fromVersion: Number(form.from.value), toVersion: Number(form.to.value), stageMap, dryRun };
  if (!dryRun && !confirm(`Move ${state.lastDryRun?.summary.jobs ?? 'these'} job(s) from v${body.fromVersion} to v${body.toVersion}?`)) return;
  try {
    const { data } = await api('POST', `/workflows/${state.key}/migrations`, body);
    state.lastDryRun = dryRun ? data : null;
    const ok = data.summary.failed === 0;
    $('#apply-migration').disabled = !(dryRun && ok && data.summary.jobs > 0);
    $('#migration-result').replaceChildren(
      el('p', { class: ok ? 'result-ok' : 'result-bad' }, data.applied
        ? `Moved ${data.summary.jobs} job(s) to v${data.toVersion}.`
        : ok ? `${data.summary.jobs} job(s) can move. Nothing has changed yet.` : `${data.summary.failed} job(s) have no matching stage. Map their stages, then dry-run again.`),
      el('table', { class: 'grid' },
        el('thead', {}, el('tr', {}, el('th', {}, 'Job'), el('th', {}, 'From'), el('th', {}, 'To'), el('th', {}, ''))),
        el('tbody', {}, data.items.slice(0, 200).map((i) => el('tr', {},
          el('td', {}, i.number), el('td', {}, humanize(i.fromStage)), el('td', {}, i.toStage ? humanize(i.toStage) : '—'),
          el('td', { class: i.ok ? 'result-ok' : 'result-bad' }, i.ok ? '✓' : i.error))))),
    );
    if (data.applied) {
      toast(`Migrated ${data.summary.jobs} job(s)`);
      await renderJobs();
    }
  } catch (err) {
    $('#migration-result').replaceChildren(el('p', { class: 'result-bad' }, describeError(err)));
  }
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

function switchTab(name) {
  for (const b of document.querySelectorAll('#detail [role="tab"]')) b.setAttribute('aria-selected', String(b.dataset.tab === name));
  for (const p of document.querySelectorAll('#detail [data-panel]')) p.hidden = p.dataset.panel !== name;
}

for (const b of document.querySelectorAll('#detail [role="tab"]')) b.addEventListener('click', () => switchTab(b.dataset.tab));

/** Top-level sections: Workflows, Forms, T&M codes. */
let page = 'workflows';
async function showPage(name, { push = true } = {}) {
  if (name === page) return;
  // Nothing is lost by switching: an unsaved draft or form version stays open for when you come back.
  page = name;
  for (const b of document.querySelectorAll('.page-tabs [role="tab"]')) b.setAttribute('aria-selected', String(b.dataset.page === name));
  for (const p of document.querySelectorAll('[data-page-panel]')) p.hidden = p.dataset.pagePanel !== name;
  if (push) history.replaceState(null, '', name === 'workflows' ? location.pathname + location.search : `#${name}`);
  try {
    if (name === 'forms') await showForms(state.jobTypes);
    if (name === 'codes') await showCodes();
  } catch (err) {
    toast(describeError(err), 'err');
  }
}
for (const b of document.querySelectorAll('.page-tabs [role="tab"]')) b.addEventListener('click', () => showPage(b.dataset.page));
$('#new-workflow').addEventListener('click', newWorkflow);
$('#retire-wf').addEventListener('click', retireWorkflow);
$('#restore-wf').addEventListener('click', restoreWorkflow);
$('#delete-wf').addEventListener('click', deleteWorkflow);
$('#add-job-type').addEventListener('click', () => editJobType());
$('#version').addEventListener('change', async (e) => {
  if (!confirmLeave()) {
    e.target.value = String(state.selected);
    return;
  }
  state.selected = e.target.value === 'draft' ? 'draft' : Number(e.target.value);
  await renderSelected();
});
$('#draft-json').addEventListener('input', () => { validateSoon(); updateDirty(); });
$('#mode-visual').addEventListener('click', () => setMode('visual'));
$('#mode-json').addEventListener('click', () => setMode('json'));
window.addEventListener('beforeunload', (e) => {
  if (isDirty() || formsDirty()) { e.preventDefault(); e.returnValue = ''; }
});
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 's') {
    const editing = page === 'workflows' && !$('#detail').hidden && !$('[data-panel="edit"]').hidden && !$('#save-draft').hidden;
    if (!editing) return;
    e.preventDefault();
    document.activeElement?.blur?.();
    saveDraft();
  }
});
$('#draft-json').addEventListener('keydown', (e) => {
  if (e.key === 'Tab' && !e.target.readOnly) {
    e.preventDefault();
    e.target.setRangeText('  ', e.target.selectionStart, e.target.selectionEnd, 'end');
  }
});
$('#start-draft').addEventListener('click', startDraft);
$('#save-draft').addEventListener('click', () => saveDraft());
$('#discard-draft').addEventListener('click', discardDraft);
$('#publish').addEventListener('click', publish);
$('#migrate-form').addEventListener('submit', (e) => {
  e.preventDefault();
  runMigration(e.submitter?.value !== 'apply');
});

startApp({
  allow: (me) => (me.scopes.includes('admin:config') ? null : 'This client lacks the admin:config scope needed to manage workflows.'),
  onReady: async () => {
    await loadLists();
    await loadLookups();
    const first = new URLSearchParams(location.search).get('workflow') ?? state.workflows[0]?.key;
    if (first && state.workflows.some((w) => w.key === first)) await selectWorkflow(first);
    const wanted = location.hash.slice(1);
    if (wanted === 'forms' || wanted === 'codes') await showPage(wanted, { push: false });
  },
});
