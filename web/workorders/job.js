// The full job page: everything about one job, and every change the signed-in person may make to it.
import { $, api, describeError, el, fmtDateTime, humanize, toast } from '/shared/app.js';
import { askFields, failureText, fieldsFromSchema, fieldsStepNeeds, stepFieldSpecs } from '/shared/fields.js';
import { openViewer, photoGrid, renderSubmission } from '/shared/evidence.js';
import { mountComments } from '/shared/comments.js';
import { abilities, addressText, cap, crewName, departmentName, fmtWindow, jobTypeOf, priorityChip, ref, relTime, slaChip, slaInfo } from './util.js';

const KNOWN_HOLDS = ['locate_pending', 'permit_pending', 'customer_unavailable', 'no_access', 'material_backorder', 'weather', 'safety_issue', 'needs_engineering', 'other'];
const ADDRESS_KEYS = [['line1', 'Street'], ['line2', 'Unit / building'], ['city', 'City'], ['state', 'State'], ['postcode', 'ZIP / postcode']];
const HISTORY_STEP = 20;

const page = { onBack: null, me: null, id: null, job: null, map: null, marker: null, editing: false, pin: undefined, historyShown: HISTORY_STEP, token: 0 };
const templates = new Map();

const section = (title, ...content) => el('section', { class: 'card-section', 'aria-label': typeof title === 'string' ? title : undefined },
  el('h3', {}, title), ...content);
const empty = (text) => el('p', { class: 'muted' }, text);
const retry412 = (err) => (err.status === 412 ? 'Someone changed this job while you had it open. Showing the latest; please try again.' : describeError(err));

async function template(key, version) {
  const k = `${key}@${version}`;
  if (!templates.has(k)) templates.set(k, api('GET', `/form-templates/${key}/versions/${version}`).then((r) => r.data).catch(() => null));
  return templates.get(k);
}

/** Every event in the job's history (oldest first), following the cursor. */
async function allHistory(id) {
  const events = [];
  let after = 0;
  for (let i = 0; i < 20; i++) {
    const { data } = await api('GET', `/jobs/${id}/history?limit=500${after ? `&after=${after}` : ''}`);
    events.push(...data.events);
    if (!data.nextCursor) break;
    after = data.nextCursor;
  }
  return events;
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

export async function showJob(id, me, { onBack } = {}) {
  page.me = me;
  if (onBack) page.onBack = onBack;
  const token = ++page.token;
  const fresh = page.id !== id;
  if (fresh) { page.historyShown = HISTORY_STEP; page.editing = false; }
  page.id = id;
  $('#list-view').hidden = true;
  const view = $('#job-view');
  view.hidden = false;
  if (fresh) {
    destroyMap();
    view.replaceChildren(el('p', { class: 'muted pad' }, 'Loading job…'));
    window.scrollTo(0, 0);
  }
  try {
    const { data: job } = await api('GET', `/jobs/${encodeURIComponent(id)}?include=tasks,holds,transitions`);
    const opt = (p, fallback) => p.catch(() => fallback);
    const [asg, usage, history, attachments, forms, children, parent, jt] = await Promise.all([
      opt(api('GET', `/jobs/${id}/assignments`).then((r) => r.data.items), []),
      opt(api('GET', `/jobs/${id}/usage`).then((r) => r.data.items), null),
      opt(allHistory(id), null),
      opt(api('GET', `/jobs/${id}/attachments`).then((r) => r.data.items), null),
      opt(api('GET', `/jobs/${id}/forms`).then((r) => r.data.items), null),
      opt(api('GET', `/jobs?parentId=${id}&limit=200&category=open,active,done,cancelled`).then((r) => r.data.items), []),
      job.parentId ? opt(api('GET', `/jobs/${job.parentId}`).then((r) => r.data), null) : null,
      jobTypeOf(job.jobType),
    ]);
    if (token !== page.token) return;
    page.job = job;
    const scroll = window.scrollY;
    await render({ job, asg, usage, history, attachments, forms, children, parent, jt });
    if (!fresh) window.scrollTo(0, scroll);
  } catch (err) {
    if (token !== page.token) return;
    const notFound = err.status === 404;
    view.replaceChildren(el('div', { class: 'pad' },
      el('p', {}, el('a', { href: '#', onclick: backToList }, '← All work orders')),
      el('h2', {}, notFound ? 'Job not found' : 'Could not load this job'),
      el('p', { class: 'muted' }, notFound ? 'It may not exist, or it is not visible to you.' : describeError(err))));
  }
}

const reload = () => showJob(page.id, page.me);

function backToList(e) {
  e?.preventDefault();
  page.onBack?.();
}

function destroyMap() {
  page.map?.remove();
  page.map = null;
  page.marker = null;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

async function render(d) {
  const { job, jt } = d;
  const can = abilities(page.me, job);
  const schema = jt?.customFieldSchema ?? {};
  document.title = `${job.number} · Work orders · Field JMS`;
  const deptName = await departmentName(job.stage.department);
  const typeName = jt?.name ?? cap(humanize(job.jobType));
  const closed = !['open', 'active'].includes(job.stage.category);

  const header = el('header', { class: 'job-head' },
    el('p', { class: 'crumbs' }, el('a', { href: '#', onclick: backToList }, '← All work orders')),
    el('div', { class: 'job-head-main' },
      el('div', { class: 'job-head-text' },
        el('p', { class: 'job-number' }, job.number, ' · ', typeName),
        el('h2', { class: 'job-title' }, job.title),
        el('div', { class: 'chips' },
          el('span', { class: `chip stage cat-${job.stage.category}` }, job.stage.name, deptName ? ` · ${deptName}` : ''),
          priorityChip(job.priority),
          slaChip(job),
          job.onHold ? el('span', { class: 'chip hold' }, `On hold: ${job.openHoldTypes.map(humanize).join(', ')}`) : null,
          closed ? el('span', { class: 'chip' }, `${cap(job.stage.category)} ${job.closedAt ? relTime(job.closedAt) : ''}`) : null)),
      el('div', { class: 'job-head-actions' },
        el('button', { type: 'button', onclick: copyLink }, 'Copy link'),
        el('button', { type: 'button', onclick: () => printWorkOrder() }, 'Print work order'),
        el('a', { class: 'button-link', href: `/board/?job=${encodeURIComponent(job.id)}` }, 'Open on the board'))));

  const main = el('div', { class: 'job-main' },
    stepsSection(job, can, schema),
    el('section', { id: 'project-view' }),
    jobSection(job, can, d),
    detailsSection(job, jt, can),
    tasksSection(job, can),
    evidenceSection(d.attachments, d.forms),
    usageSection(job, d.usage, can),
    notesSection(job),
    historySection(d.history));

  const side = el('aside', { class: 'job-side' },
    holdsSection(job, can),
    bookingsSection(job, d.asg),
    contactSection(job),
    refsSection(job),
    relatedSection(job, d.parent, d.children));

  $('#job-view').replaceChildren(header, el('div', { class: 'job-grid' }, main, side));
  mountMap(job);
  buildWorkOrder(d, typeName, deptName);
  if (page.editing) startEdit();
  // Typed values for each step's needs are filled in asynchronously (names, crews): re-render is cheap.
  fillAsync();
}

/** Crew names and the like that come from cached reference data. */
async function fillAsync() {
  for (const n of document.querySelectorAll('[data-crew]')) n.textContent = await crewName(n.dataset.crew);
  for (const n of document.querySelectorAll('[data-dept]')) n.textContent = await departmentName(n.dataset.dept);
}

// --- Next steps ---------------------------------------------------------------

function stepsSection(job, can, schema) {
  if (!job.transitions?.length) return section('Next steps', empty(['done', 'cancelled'].includes(job.stage.category) ? 'This job is finished.' : 'No steps lead out of this stage.'));
  const list = el('div', { class: 'steps' }, job.transitions.map((t) => {
    const onlyInput = !!fieldsStepNeeds(t);
    const runnable = can.transition && (t.allowed || onlyInput);
    return el('div', { class: `step${t.allowed ? ' allowed' : ''}` },
      el('div', { class: 'step-head' },
        el('strong', {}, t.name),
        runnable
          ? el('button', { class: `small${t.allowed ? ' primary' : ''}`, type: 'button', onclick: () => runTransition(job, t, schema) }, onlyInput ? `${t.name}…` : t.name)
          : el('span', { class: 'muted small' }, t.allowed ? 'Not available to you' : 'Blocked')),
      onlyInput ? el('p', { class: 'muted small' }, t.failures.map((f) => failureText(f, schema)).join('; ')) : null,
      !t.allowed && !onlyInput ? el('ul', { class: 'why' }, t.failures.map((f) => el('li', {}, failureText(f, schema)))) : null);
  }));
  return section('Next steps', list);
}

async function runTransition(job, t, schema) {
  let input;
  const needs = fieldsStepNeeds(t);
  if (needs?.length) {
    input = await askFields(t.name, stepFieldSpecs(needs, schema), { initial: job.customData, intro: 'These are saved on the job as part of this step.', okLabel: t.name });
    if (!input) return;
  }
  try {
    await api('POST', `/jobs/${job.id}/transitions`, { transition: t.key, input }, { 'if-match': `"${job.version}"` });
    toast(`${job.number}: ${t.name}`);
  } catch (err) {
    toast(retry412(err), 'err');
  }
  await reload();
}

// --- Job (edit) ---------------------------------------------------------------

function jobSection(job, can, d) {
  const isPoint = !job.location || job.location.type === 'Point';
  const view = el('div', { class: 'job-info', id: 'job-info' },
    el('dl', { class: 'kv' },
      el('dt', {}, 'Address'), el('dd', {}, addressText(job.address) || el('span', { class: 'muted' }, 'No address')),
      el('dt', {}, 'Map pin'), el('dd', {}, job.location
        ? (isPoint ? `${job.location.coordinates[1].toFixed(5)}, ${job.location.coordinates[0].toFixed(5)}` : `${humanize(job.location.type)} (drawn in GIS)`)
        : el('span', { class: 'muted' }, 'Not placed yet')),
      el('dt', {}, 'Created'), el('dd', {}, `${fmtDateTime(job.createdAt)}`),
      el('dt', {}, 'Updated'), el('dd', {}, `${fmtDateTime(job.updatedAt)}`),
      el('dt', {}, 'Workflow'), el('dd', {}, `${humanize(job.workflow.key)} v${job.workflow.version}`)),
    el('h4', {}, 'Notes'),
    job.description ? el('p', { class: 'job-description' }, job.description) : empty('No notes.'),
    can.editJob ? el('p', {}, el('button', { type: 'button', onclick: startEdit }, 'Edit job')) : null);
  const edit = el('form', { class: 'job-edit', id: 'job-edit', hidden: true, onsubmit: (e) => saveEdit(e, job) },
    el('label', {}, 'Title', el('input', { name: 'title', required: true, maxlength: 300, value: job.title })),
    el('label', {}, 'Priority', el('select', { name: 'priority' },
      ['emergency', 'high', 'normal', 'low'].map((p) => el('option', { value: p, selected: job.priority === p }, cap(p))))),
    el('label', {}, 'Notes', el('textarea', { name: 'description', rows: 4, maxlength: 10000 }, job.description ?? '')),
    el('fieldset', {}, el('legend', {}, 'Address'),
      el('div', { class: 'addr-grid' }, ADDRESS_KEYS.map(([k, label]) => el('label', {}, label, el('input', { name: `addr_${k}`, value: job.address?.[k] ?? '' }))))),
    el('fieldset', {}, el('legend', {}, 'Site contact'),
      el('div', { class: 'addr-grid' },
        el('label', {}, 'Name', el('input', { name: 'contact_name', maxlength: 200, value: job.siteContact?.name ?? '' })),
        el('label', {}, 'Phone', el('input', { name: 'contact_phone', type: 'tel', maxlength: 50, value: job.siteContact?.phone ?? '' }))),
      el('label', {}, 'Access notes', el('textarea', { name: 'contact_notes', rows: 2, maxlength: 2000, placeholder: 'Gate code, dog, which door…' }, job.siteContact?.notes ?? ''))),
    el('p', { class: 'muted small', id: 'pin-hint' }, isPoint
      ? 'Drag the pin, or click the map to move it.'
      : 'This job\'s location is a line or area from GIS; it is not changed here.'),
    el('p', { class: 'error', id: 'edit-error', role: 'alert' }),
    el('menu', {},
      isPoint ? el('button', { type: 'button', id: 'remove-pin', onclick: () => setPin(null) }, 'Remove pin') : null,
      el('button', { type: 'button', onclick: cancelEdit }, 'Cancel'),
      el('button', { type: 'submit', class: 'primary' }, 'Save job')));
  return section('Job', el('div', { class: 'job-split' }, el('div', {}, view, edit), el('div', { class: 'map-box' }, el('div', { id: 'job-map', role: 'img', 'aria-label': 'Map of the job location' }))));
}

function startEdit() {
  page.editing = true;
  if (page.pin === undefined) page.pin = page.job.location?.type === 'Point' ? [...page.job.location.coordinates] : null;
  $('#job-info').hidden = true;
  $('#job-edit').hidden = false;
  $('#job-edit').title.focus();
  if (page.marker) page.marker.dragging?.enable();
  page.map?.getContainer().classList.add('editing');
}

function cancelEdit() {
  page.editing = false;
  page.pin = undefined;
  reload();
}

function setPin(lonLat) {
  page.pin = lonLat;
  if (!page.map) return;
  if (!lonLat) { page.marker?.remove(); page.marker = null; $('#pin-hint').textContent = 'No pin. Click the map to place one.'; return; }
  const ll = [lonLat[1], lonLat[0]];
  if (!page.marker) {
    page.marker = L.marker(ll, { draggable: true, title: 'Job location', alt: 'Job location' }).addTo(page.map);
    page.marker.on('dragend', () => { const p = page.marker.getLatLng(); setPin([+p.lng.toFixed(6), +p.lat.toFixed(6)]); });
  } else page.marker.setLatLng(ll);
  $('#pin-hint').textContent = `Pin at ${lonLat[1].toFixed(5)}, ${lonLat[0].toFixed(5)}. Drag it or click the map to move it.`;
}

async function saveEdit(e, job) {
  e.preventDefault();
  const f = e.target;
  const patch = {};
  const title = f.title.value.trim();
  if (title !== job.title) patch.title = title;
  if (f.priority.value !== job.priority) patch.priority = f.priority.value;
  const description = f.description.value.trim() || null;
  if (description !== (job.description ?? null)) patch.description = description;
  // Address: the known keys from the form, other keys the job already had are kept.
  const address = { ...(job.address ?? {}) };
  for (const [k] of ADDRESS_KEYS) {
    const v = f[`addr_${k}`].value.trim();
    if (v) address[k] = v; else delete address[k];
  }
  const nextAddress = Object.keys(address).length ? address : null;
  if (JSON.stringify(nextAddress) !== JSON.stringify(job.address ?? null)) patch.address = nextAddress;
  const contact = { name: f.contact_name.value.trim() || null, phone: f.contact_phone.value.trim() || null, notes: f.contact_notes.value.trim() || null };
  const nextContact = contact.name || contact.phone || contact.notes ? contact : null;
  if (JSON.stringify(nextContact) !== JSON.stringify(job.siteContact ?? null)) patch.siteContact = nextContact;
  if (!job.location || job.location.type === 'Point') {
    const before = job.location?.coordinates ?? null;
    const after = page.pin ?? null;
    if (JSON.stringify(before) !== JSON.stringify(after)) patch.location = after ? { type: 'Point', coordinates: after } : null;
  }
  if (!Object.keys(patch).length) { cancelEdit(); return; }
  try {
    await api('PATCH', `/jobs/${job.id}`, patch, { 'if-match': `"${job.version}"` });
    toast(`${job.number}: saved`);
    page.editing = false;
    page.pin = undefined;
  } catch (err) {
    if (err.status === 412) { toast(retry412(err), 'err'); page.editing = false; page.pin = undefined; }
    else { $('#edit-error').textContent = describeError(err); return; }
  }
  await reload();
}

function mountMap(job) {
  destroyMap();
  const box = $('#job-map');
  if (!box || !window.L) { if (box) box.replaceChildren(empty('The map could not load.')); return; }
  const map = L.map(box, { zoomControl: true, scrollWheelZoom: false, zoomAnimation: false, fadeAnimation: false, markerZoomAnimation: false });
  page.map = map;
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; OpenStreetMap contributors' }).addTo(map);
  const loc = job.location;
  if (loc && loc.type !== 'Point') {
    const layer = L.geoJSON(loc).addTo(map);
    map.fitBounds(layer.getBounds(), { padding: [20, 20], maxZoom: 17 });
  } else if (loc) {
    map.setView([loc.coordinates[1], loc.coordinates[0]], 16);
  } else {
    map.setView([39.5, -98.35], 4);
  }
  const pin = page.editing && page.pin !== undefined ? page.pin : loc?.type === 'Point' ? loc.coordinates : null;
  if (pin) {
    page.marker = L.marker([pin[1], pin[0]], { draggable: true, title: 'Job location', alt: 'Job location' }).addTo(map);
    page.marker.on('dragend', () => { const p = page.marker.getLatLng(); setPin([+p.lng.toFixed(6), +p.lat.toFixed(6)]); });
    if (!page.editing) page.marker.dragging.disable();
  }
  map.on('click', (e) => {
    if (!page.editing || (loc && loc.type !== 'Point')) return;
    setPin([+e.latlng.lng.toFixed(6), +e.latlng.lat.toFixed(6)]);
  });
  setTimeout(() => { if (page.map === map) map.invalidateSize({ animate: false }); }, 50);
}

// --- Job details (custom fields) -----------------------------------------------

function detailsSection(job, jt, can) {
  const schema = jt?.customFieldSchema;
  const specs = schema ? fieldsFromSchema(schema) : [];
  if (!specs.length && !Object.keys(job.customData).length) return section('Job details', empty('This job type has no extra fields.'));
  // Only what is filled in; "Edit details" shows every field.
  const has = (v) => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && !v.length);
  const filledSchema = schema ? { ...schema, properties: Object.fromEntries(Object.entries(schema.properties ?? {}).filter(([k]) => has(job.customData[k]))) } : null;
  const anyFilled = Object.values(job.customData).some(has);
  let shown = empty('Nothing filled in yet. Steps ask for these when they need them.');
  if (anyFilled) {
    shown = renderSubmission(filledSchema ? { name: '', schema: filledSchema, ui: {} } : null, { data: Object.fromEntries(Object.entries(job.customData).filter(([, v]) => has(v))) });
    shown.classList.add('details-view');
  }
  return section('Job details', shown,
    can.editDetails && specs.length ? el('p', {}, el('button', { type: 'button', onclick: () => editDetails(job, specs) }, 'Edit details')) : null);
}

async function editDetails(job, specs) {
  const values = await askFields(`${job.number}: details`, specs.map((f) => ({ ...f, required: false })), { initial: job.customData, okLabel: 'Save details' });
  if (!values) return;
  const patch = { ...values };
  for (const f of specs) if (!(f.name in values) && job.customData[f.name] !== undefined) patch[f.name] = null;
  try {
    await api('PATCH', `/jobs/${job.id}`, { customData: patch }, { 'if-match': `"${job.version}"` });
    toast(`${job.number}: details saved`);
  } catch (err) {
    toast(retry412(err), 'err');
  }
  await reload();
}

// --- Holds --------------------------------------------------------------------

function holdsSection(job, can) {
  const open = job.holds.filter((h) => h.open);
  const cleared = job.holds.filter((h) => !h.open);
  const dl = $('#hold-types');
  if (dl && !dl.children.length) dl.append(...KNOWN_HOLDS.map((k) => el('option', { value: k }, cap(humanize(k)))));
  const holdLine = (h) => el('li', { class: 'hold-line' },
    el('div', {}, el('strong', {}, cap(humanize(h.type))), h.reason ? `: ${h.reason}` : '',
      el('span', { class: 'muted small block' }, `Added ${fmtDateTime(h.createdAt)}${h.createdBy.startsWith('workflow:') ? ' by the workflow' : ''}${h.expectedClearAt ? ` · expected to clear ${fmtDateTime(h.expectedClearAt)}` : ''}`)),
    can.holds ? el('button', { class: 'small', type: 'button', onclick: () => clearHold(job, h) }, 'Clear hold') : null);
  const type = el('input', { name: 'type', list: 'hold-types', placeholder: 'Pick or type a hold type', required: true, pattern: '[A-Za-z][A-Za-z0-9_ ]*', 'aria-label': 'Hold type' });
  const reason = el('input', { name: 'reason', placeholder: 'Reason (optional)', 'aria-label': 'Hold reason', maxlength: 500 });
  const form = can.holds ? el('form', {
    class: 'inline-form',
    onsubmit: async (e) => {
      e.preventDefault();
      const t = type.value.trim().toLowerCase().replace(/\s+/g, '_');
      try {
        await api('POST', `/jobs/${job.id}/holds`, { type: t, reason: reason.value.trim() || null });
        toast(`${job.number}: on hold (${humanize(t)})`);
      } catch (err) { toast(describeError(err), 'err'); }
      await reload();
    },
  }, type, reason, el('button', { class: 'small', type: 'submit' }, 'Put on hold')) : null;
  return section(`Holds${open.length ? ` (${open.length} open)` : ''}`,
    open.length ? el('ul', { class: 'plain' }, open.map(holdLine)) : empty('Not on hold.'),
    form,
    cleared.length ? el('details', { class: 'sub' }, el('summary', {}, `Cleared holds (${cleared.length})`),
      el('ul', { class: 'plain' }, cleared.map((h) => el('li', { class: 'muted small' },
        `${cap(humanize(h.type))}: added ${fmtDateTime(h.createdAt)}, cleared ${fmtDateTime(h.clearedAt)}${h.clearNote ? ` (${h.clearNote})` : ''}`)))) : null);
}

async function clearHold(job, h) {
  try {
    await api('POST', `/jobs/${job.id}/holds/clear`, { holdIds: [h.id] });
    toast(`${job.number}: ${humanize(h.type)} cleared`);
  } catch (err) { toast(describeError(err), 'err'); }
  await reload();
}

// --- Tasks --------------------------------------------------------------------

function tasksSection(job, can) {
  const order = { open: 0, in_progress: 1, done: 2, cancelled: 3 };
  const tasks = [...job.tasks].sort((a, b) => order[a.status] - order[b.status]);
  const openCount = tasks.filter((t) => t.status === 'open' || t.status === 'in_progress').length;
  const next = { open: [['in_progress', 'Start task'], ['done', 'Mark done']], in_progress: [['done', 'Mark done'], ['open', 'Reopen task']], done: [['open', 'Reopen task']], cancelled: [['open', 'Reopen task']] };
  const line = (t) => el('li', { class: `task-line status-${t.status}` },
    el('div', {},
      el('span', { class: `chip task-${t.status}` }, cap(humanize(t.status))), ' ',
      el('strong', {}, t.title),
      el('span', { class: 'muted small block' },
        el('span', { 'data-dept': t.department }, t.department),
        t.dueAt ? ` · due ${fmtDateTime(t.dueAt)}` : '', t.assignee ? ` · ${t.assignee}` : '',
        t.completedAt ? ` · done ${fmtDateTime(t.completedAt)}` : ''),
      t.description ? el('span', { class: 'small block' }, t.description) : null),
    can.taskDept(t.department) && !['done', 'cancelled'].includes(job.stage.category)
      ? el('div', { class: 'task-actions' }, (next[t.status] ?? []).map(([status, label]) =>
        el('button', { class: 'small', type: 'button', onclick: () => setTaskStatus(job, t, status) }, label)))
      : null);
  const deptSelect = el('select', { name: 'department', required: true, 'aria-label': 'Department' });
  ref.departments().then((ds) => {
    const mine = ds.filter((d) => can.taskDept(d.key));
    deptSelect.replaceChildren(...mine.map((d) => el('option', { value: d.key, selected: d.key === job.stage.department }, d.name)));
  });
  const form = can.tasks && ['open', 'active'].includes(job.stage.category) ? el('form', {
    class: 'task-form',
    onsubmit: async (e) => {
      e.preventDefault();
      const f = e.target;
      const due = f.dueAt.value ? new Date(f.dueAt.value).toISOString() : null;
      try {
        await api('POST', `/jobs/${job.id}/tasks`, { title: f.title.value.trim(), department: f.department.value, dueAt: due });
        toast(`${job.number}: task added`);
      } catch (err) { toast(describeError(err), 'err'); }
      await reload();
    },
  },
  el('label', {}, 'New task', el('input', { name: 'title', required: true, maxlength: 300, placeholder: 'What needs doing' })),
  el('label', {}, 'Department', deptSelect),
  el('label', {}, 'Due', el('input', { name: 'dueAt', type: 'datetime-local' })),
  el('button', { type: 'submit', class: 'small' }, 'Add task')) : null;
  return section(`Tasks${tasks.length ? ` (${openCount} open)` : ''}`,
    tasks.length ? el('ul', { class: 'plain tasks' }, tasks.map(line)) : empty('No tasks.'),
    form);
}

async function setTaskStatus(job, t, status) {
  try {
    await api('PATCH', `/tasks/${t.id}`, { status }, { 'if-match': `"${t.version}"` });
    toast(`${t.title}: ${humanize(status)}`);
  } catch (err) {
    toast(err.status === 412 ? 'That task changed while you had it open. Showing the latest.' : describeError(err), 'err');
  }
  await reload();
}

// --- Bookings -----------------------------------------------------------------

function bookingsSection(job, asg) {
  const live = ['scheduled', 'en_route', 'on_site'];
  const sorted = [...asg].sort((a, b) => (live.includes(b.status) - live.includes(a.status)) || a.windowStart.localeCompare(b.windowStart));
  return section('Crew bookings',
    sorted.length ? el('ul', { class: 'plain' }, sorted.map((a) => el('li', { class: a.status === 'cancelled' ? 'muted' : '' },
      el('strong', { 'data-crew': a.crewId }, a.crewId), ' ',
      el('span', { class: `chip status-${a.status}` }, cap(humanize(a.status))),
      el('span', { class: 'small block' }, fmtWindow(a.windowStart, a.windowEnd)),
      a.notes ? el('span', { class: 'muted small block' }, a.notes) : null)))
      : empty('Not booked yet.'),
    el('p', { class: 'small' }, el('a', { href: `/board/?job=${encodeURIComponent(job.id)}` }, sorted.length ? 'See it on the dispatch board' : 'Book a crew on the dispatch board')));
}

// --- Site contact, refs, related -------------------------------------------------

function contactSection(job) {
  const c = job.siteContact;
  return section('Site contact', c
    ? el('dl', { class: 'kv' },
      el('dt', {}, 'Name'), el('dd', {}, c.name ?? '—'),
      el('dt', {}, 'Phone'), el('dd', {}, c.phone ? el('a', { href: `tel:${c.phone.replace(/[^\d+]/g, '')}` }, c.phone) : '—'),
      el('dt', {}, 'Access'), el('dd', { class: 'pre' }, c.notes ?? '—'))
    : empty('No site contact.'));
}

function refsSection(job) {
  return section('External records', job.externalRefs.length
    ? el('ul', { class: 'plain' }, job.externalRefs.map((r) => el('li', {},
      el('span', { class: 'chip' }, r.system), ' ', el('code', {}, r.externalId),
      el('span', { class: 'muted small block' }, `Synced ${fmtDateTime(r.syncedAt)}`))))
    : empty('Not linked to other systems.'));
}

function relatedSection(job, parent, children) {
  const jobLink = (j) => el('a', { href: `#job=${encodeURIComponent(j.id)}` }, j.number);
  if (!job.parentId && !children.length) return section('Related jobs', empty('No parent or child jobs.'));
  return section('Related jobs',
    job.parentId ? el('p', {}, 'Part of ', parent ? [jobLink(parent), ` ${parent.title}`] : el('code', {}, job.parentId)) : null,
    children.length ? el('ul', { class: 'plain' }, children.map((c) => el('li', {},
      jobLink(c), ` ${c.title} `, el('span', { class: `chip stage cat-${c.stage.category}` }, c.stage.name)))) : null);
}

// --- Evidence -----------------------------------------------------------------

function evidenceSection(attachments, forms) {
  const formsBox = el('div', { class: 'forms-list' });
  if (forms === null) formsBox.append(empty('Forms could not be loaded.'));
  else if (!forms.length) formsBox.append(empty('No forms submitted.'));
  else {
    const sorted = [...forms].sort((a, b) => b.submittedAt.localeCompare(a.submittedAt));
    Promise.all(sorted.map((s) => template(s.templateKey, s.templateVersion))).then((ts) => {
      formsBox.replaceChildren(...sorted.map((s, i) => el('details', { class: 'form-sub', open: i < 2 },
        el('summary', {}, `${ts[i]?.name ?? cap(humanize(s.templateKey))} · ${fmtDateTime(s.submittedAt)}`),
        renderSubmission(ts[i], s))));
    });
  }
  let files;
  if (attachments === null) files = empty('Photos and files could not be loaded.');
  else if (!attachments.length) files = empty('No photos or files yet.');
  else files = photoGrid(attachments, { onOpen: (i, list) => openViewer(list, i) });
  return section('Evidence',
    el('h4', {}, `Photos and files${attachments?.length ? ` (${attachments.length})` : ''}`), files,
    el('h4', {}, `Forms${forms?.length ? ` (${forms.length})` : ''}`), formsBox);
}

// --- Time & materials -------------------------------------------------------------

function usageSection(job, usage, can) {
  if (usage === null) return section('Time & materials', empty('Time and materials could not be loaded.'));
  const waiting = usage.filter((u) => u.status === 'submitted').length;
  const review = async (u, decision) => {
    let note = null;
    if (decision === 'reject') {
      const v = await askFields(`Reject ${humanize(u.code)} × ${u.quantity}`, [{ name: 'note', label: 'Why? The person who entered it sees this.', type: 'textarea', required: true }], { okLabel: 'Reject entry' });
      if (!v?.note?.trim()) return;
      note = v.note.trim();
    }
    try {
      await api('POST', `/usage/${u.id}/review`, { decision, note });
      toast(`${humanize(u.code)} ${decision === 'approve' ? 'approved' : 'rejected'}`);
    } catch (err) { toast(describeError(err), 'err'); }
    await reload();
  };
  const title = `Time & materials${usage.length ? ` (${usage.length}${waiting ? `, ${waiting} to review` : ''})` : ''}`;
  if (!usage.length) return section(title, empty('None recorded.'));
  return section(title, el('div', { class: 'table-scroll' }, el('table', { class: 'mini' },
    el('thead', {}, el('tr', {}, ['Date', 'Item', 'Qty', 'Who', 'Status', ''].map((h) => el('th', { scope: 'col' }, h)))),
    el('tbody', {}, usage.map((u) => el('tr', {},
      el('td', {}, u.workDate),
      el('td', {}, cap(humanize(u.code)), el('span', { class: 'muted small block' }, cap(u.kind))),
      el('td', { class: 'num' }, `${u.quantity} ${u.unit}`),
      el('td', {}, u.worker ?? '—'),
      el('td', {}, el('span', { class: `chip usage-${u.status}` }, cap(humanize(u.status))), u.reviewNote ? el('span', { class: 'muted small block' }, u.reviewNote) : null),
      el('td', { class: 'actions' },
        can.reviewUsage && u.status === 'submitted' ? [
          el('button', { class: 'small primary', type: 'button', onclick: () => review(u, 'approve') }, 'Approve'), ' ',
          el('button', { class: 'small', type: 'button', onclick: () => review(u, 'reject') }, 'Reject…')] : null,
        can.reviewUsage && u.status === 'approved' ? el('button', { class: 'small', type: 'button', onclick: () => review(u, 'reject') }, 'Reopen for review…') : null)))))));
}

// --- Notes ----------------------------------------------------------------------

function notesSection(job) {
  const box = el('div', { class: 'notes-box' });
  try {
    mountComments(box, { jobId: job.id, me: page.me, fetchJson: async (path) => (await api('GET', path)).data });
  } catch (err) {
    box.append(empty(`Notes could not be shown: ${err.message}`));
  }
  // The notes thread brings its own heading.
  return el('section', { class: 'card-section notes-section', 'aria-label': 'Notes' }, box);
}

// --- History --------------------------------------------------------------------

function describeEvent(e) {
  const d = e.data ?? {};
  switch (e.type) {
    case 'job.created': return 'Created the job';
    case 'job.stage_changed': return `${cap(humanize(d.transition ?? 'moved'))}: ${humanize(d.from ?? '')} → ${humanize(d.to ?? '')}${d.comment ? ` (“${d.comment}”)` : ''}`;
    case 'job.updated': return `Edited ${Object.keys(d.changes ?? {}).map((k) => humanize(k.replace(/([A-Z])/g, ' $1').toLowerCase())).join(', ')}`;
    case 'job.assigned': return d.previousOrgId ? 'Moved to another company' : 'Assigned to a company';
    case 'hold.added': return `Put on hold: ${humanize(d.hold?.type)}${d.hold?.reason ? ` (${d.hold.reason})` : ''}`;
    case 'hold.cleared': return `Hold cleared: ${humanize(d.hold?.type)}${d.hold?.clearNote ? ` (${d.hold.clearNote})` : ''}`;
    case 'task.created': return `Task added: ${d.task?.title ?? ''}`;
    case 'task.updated': return `Task ${d.task?.title ?? ''}: ${d.changes?.status ? humanize(d.changes.status.to) : 'edited'}`;
    case 'task.completed': return `Task done: ${d.task?.title ?? ''}`;
    case 'assignment.created': return `Crew booked for ${d.assignment ? fmtWindow(d.assignment.windowStart, d.assignment.windowEnd) : 'a visit'}`;
    case 'assignment.updated': return `Booking ${d.assignment ? humanize(d.assignment.status) : 'changed'}`;
    case 'form.submitted': return `Form submitted: ${humanize(d.submission?.templateKey ?? '')}`;
    case 'attachment.added': return `File added: ${d.attachment?.filename ?? ''}`;
    case 'attachment.deleted': return `File removed: ${d.attachment?.filename ?? ''}`;
    case 'usage.recorded': return `Time & materials recorded: ${humanize(d.usage?.code ?? '')}`;
    case 'usage.approved': return `Time & materials approved: ${humanize(d.usage?.code ?? '')}`;
    case 'usage.rejected': return `Time & materials rejected: ${humanize(d.usage?.code ?? '')}`;
    case 'job.sla_breached': return 'SLA breached';
    case 'job.notified': return `Alert sent: ${d.message ?? ''}`;
    case 'job.sent': return `Sent to ${humanize(d.target ?? '')}`;
    case 'job.external_ref_linked': return `Linked ${d.externalRef?.system}:${d.externalRef?.externalId}`;
    default: return cap(humanize(e.type.replace('.', ' ')));
  }
}

function historySection(events) {
  if (events === null) return section('History', empty('History could not be loaded.'));
  const recent = [...events].reverse();
  const list = el('ol', { class: 'history' });
  const more = el('button', { type: 'button', class: 'small' }, 'Show more');
  const draw = () => {
    list.replaceChildren(...recent.slice(0, page.historyShown).map((e) => el('li', {},
      el('span', { class: 'muted small' }, `${fmtDateTime(e.time)} · ${e.data?.actor?.name ?? 'System'}`),
      el('span', { class: 'block' }, describeEvent(e)))));
    more.hidden = page.historyShown >= recent.length;
    more.textContent = `Show more (${recent.length - page.historyShown} older)`;
  };
  more.onclick = () => { page.historyShown += HISTORY_STEP * 2; draw(); };
  draw();
  return section(`History (${events.length})`, recent.length ? list : empty('Nothing yet.'), more);
}

// ---------------------------------------------------------------------------
// Copy link, print
// ---------------------------------------------------------------------------

async function copyLink() {
  const url = `${location.origin}/workorders/#job=${encodeURIComponent(page.id)}`;
  try {
    await navigator.clipboard.writeText(url);
    toast('Link copied');
  } catch {
    toast(`Copy this link: ${url}`, 'warn');
  }
}

function printWorkOrder() {
  window.print();
}

function buildWorkOrder(d, typeName, deptName) {
  const { job, jt, asg } = d;
  const live = asg.filter((a) => ['scheduled', 'en_route', 'on_site'].includes(a.status)).sort((a, b) => a.windowStart.localeCompare(b.windowStart));
  const booking = live[0];
  const specs = jt?.customFieldSchema ? fieldsFromSchema(jt.customFieldSchema) : [];
  const filled = specs.filter((f) => job.customData[f.name] !== undefined && job.customData[f.name] !== null && job.customData[f.name] !== '');
  const show = (f, v) => (f.type === 'boolean' ? (v ? 'Yes' : 'No') : f.type === 'datetime' ? fmtDateTime(v)
    : Array.isArray(v) ? `${v.length} item(s)` : typeof v === 'object' ? JSON.stringify(v) : cap(humanize(String(v))));
  const tasks = job.tasks.filter((t) => t.status !== 'cancelled');
  const c = job.siteContact;
  const s = slaInfo(job);
  const wo = $('#work-order');
  wo.replaceChildren(
    el('header', { class: 'wo-head' },
      el('div', {}, el('h1', {}, 'Work order'), el('p', {}, `${typeName} · ${job.stage.name}${deptName ? ` (${deptName})` : ''}`)),
      el('div', { class: 'wo-num' }, el('strong', {}, job.number), el('span', {}, `Printed ${fmtDateTime(new Date().toISOString())}`))),
    el('h2', {}, job.title),
    el('div', { class: 'wo-cols' },
      el('div', {},
        el('h3', {}, 'Site'),
        el('p', {}, addressText(job.address) || 'No address'),
        job.location?.type === 'Point' ? el('p', { class: 'small' }, `GPS ${job.location.coordinates[1].toFixed(5)}, ${job.location.coordinates[0].toFixed(5)}`) : null,
        el('h3', {}, 'Site contact'),
        c ? el('p', {}, [c.name, c.phone].filter(Boolean).join(' · ') || '—', c.notes ? el('span', { class: 'block' }, `Access: ${c.notes}`) : null) : el('p', {}, '—')),
      el('div', {},
        el('h3', {}, 'Job'),
        el('p', {}, `Priority: ${cap(job.priority)}`, s ? el('span', { class: 'block' }, `SLA due ${fmtDateTime(s.due)}`) : null,
          job.onHold ? el('span', { class: 'block' }, `On hold: ${job.openHoldTypes.map(humanize).join(', ')}`) : null),
        el('h3', {}, 'Crew'),
        el('p', {}, booking ? [el('span', { 'data-crew': booking.crewId }, booking.crewId), el('span', { class: 'block' }, fmtWindow(booking.windowStart, booking.windowEnd))] : 'Not booked'))),
    el('div', {}, job.description ? [el('h3', {}, 'Notes'), el('p', { class: 'pre' }, job.description)] : null),
    el('div', {}, filled.length ? [el('h3', {}, 'Details'), el('dl', { class: 'wo-kv' }, filled.flatMap((f) => [el('dt', {}, f.label), el('dd', {}, show(f, job.customData[f.name]))]))] : null),
    el('h3', {}, 'Tasks'),
    tasks.length
      ? el('ul', { class: 'wo-tasks' }, tasks.map((t) => el('li', {}, el('span', { class: 'box' }, t.status === 'done' ? '✓' : ''), t.title, el('span', { class: 'small' }, ' · '), el('span', { class: 'small', 'data-dept': t.department }, t.department))))
      : el('p', {}, 'No tasks.'),
    el('h3', {}, 'Work done'),
    el('div', { class: 'wo-lines' }, el('span'), el('span'), el('span')),
    el('div', { class: 'wo-times' }, el('span', {}, 'Arrived ________'), el('span', {}, 'Left ________')),
    el('div', { class: 'wo-sign' },
      el('div', {}, el('span', { class: 'line' }), el('span', {}, 'Technician signature')),
      el('div', {}, el('span', { class: 'line' }), el('span', {}, 'Date')),
      el('div', {}, el('span', { class: 'line' }), el('span', {}, 'Customer signature')),
      el('div', {}, el('span', { class: 'line' }), el('span', {}, 'Date'))));
}

export function leaveJob() {
  page.token++;
  page.id = null;
  page.editing = false;
  page.pin = undefined;
  destroyMap();
  $('#work-order').replaceChildren();
}
