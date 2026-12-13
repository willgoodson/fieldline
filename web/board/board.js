// Dispatch board: a thin client of the public JMS API (no private endpoints).
import { mountComments } from '/shared/comments.js';
import { $, addressText, api, describeError, el, fmtDateTime, humanize, startApp, toast } from '/shared/app.js';
import { askFields, failureText, fieldControl, fieldsFromSchema, fieldsStepNeeds, readFields, stepFieldSpecs } from '/shared/fields.js';

const jobTypeCache = new Map();
/** The job type (with its field schema), fetched once per page load. */
async function jobTypeOf(key) {
  if (!jobTypeCache.has(key)) jobTypeCache.set(key, api('GET', `/job-types/${key}`).then((r) => r.data).catch(() => null));
  return jobTypeCache.get(key);
}

const DAY = 86_400_000;

const state = {
  me: null,
  weekStart: startOfWeek(new Date()),
  dept: '',
  q: '',
  crews: [],
  items: [],      // schedule items (assignment + crew + job summary)
  queue: [],      // jobs needing a crew
  queueMore: false, // queue hit the 200-job limit
  urgent: false,  // sort queue by urgency
  cursor: null,   // change-feed cursor for live refresh
  selectedJobId: null,
  map: null,
  markers: null,
  fitted: false,
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function startOfWeek(d) {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const dow = (x.getDay() + 6) % 7; // Monday = 0
  return new Date(x.getTime() - dow * DAY);
}
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const sameDay = (a, b) => ymd(a) === ymd(b);
const fmtTime = (d) => d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }).replace(':00', '').replace(/\s?([AP])M/i, (_, x) => x.toLowerCase());
const fmtDay = (d) => d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });


function slaInfo(job) {
  const due = job.stage && typeof job.stage === 'object' ? job.stage.slaDueAt : null;
  if (!due) return null;
  const mins = Math.round((new Date(due).getTime() - Date.now()) / 60_000);
  const abs = Math.abs(mins);
  const span = abs >= 2880 ? `${Math.round(abs / 1440)} d` : abs >= 60 ? `${Math.round(abs / 60)} h` : `${abs} min`;
  if (mins < 0) return { due, mins, text: `overdue ${span}`, cls: 'overdue' };
  return { due, mins, text: `${span} left`, cls: mins < 120 ? 'soon' : '' };
}

const PRIO_RANK = { emergency: 0, high: 1, normal: 2, low: 3 };
function byUrgency(a, b) {
  const sa = slaInfo(a), sb = slaInfo(b);
  const oa = sa && sa.mins < 0 ? 0 : 1, ob = sb && sb.mins < 0 ? 0 : 1;
  if (oa !== ob) return oa - ob;
  const pa = PRIO_RANK[a.priority] ?? 2, pb = PRIO_RANK[b.priority] ?? 2;
  if (pa !== pb) return pa - pb;
  const da = sa ? new Date(sa.due).getTime() : Infinity, db = sb ? new Date(sb.due).getTime() : Infinity;
  return da - db;
}

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------

async function load() {
  const from = state.weekStart;
  const to = addDays(from, 7);
  const dept = state.dept ? `&department=${encodeURIComponent(state.dept)}` : '';
  const q = state.q ? `&q=${encodeURIComponent(state.q)}` : '';
  const [crews, schedule, queue] = await Promise.all([
    api('GET', `/crews?active=true${dept}`),
    api('GET', `/schedule?from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(to.toISOString())}${dept}`),
    api('GET', `/jobs?hasAssignment=false&category=open,active&limit=200${q}${dept}`),
  ]);
  state.crews = crews.data.items;
  state.items = schedule.data.items;
  state.queue = queue.data.items;
  state.queueMore = Boolean(queue.data.nextCursor) || queue.data.items.length >= 200;
  render();
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function matchesSearch(job) {
  if (!state.q) return true;
  const q = state.q.toLowerCase();
  return job.number.toLowerCase().includes(q) || job.title.toLowerCase().includes(q);
}

function render() {
  const from = state.weekStart;
  $('#range-label').textContent = `${fmtDay(from)} – ${fmtDay(addDays(from, 6))}`;
  renderQueue();
  renderBoard();
  renderMap();
}

function jobCard(job, { draggable = true, assignment = null } = {}) {
  const card = el('li', {
    class: `card prio-${job.priority}${state.selectedJobId === job.id ? ' selected' : ''}`,
    tabindex: 0,
    draggable: draggable ? 'true' : null,
    dataset: { jobId: job.id },
    onclick: () => openDrawer(job.id),
    onkeydown: (e) => { if (e.key === 'Enter') openDrawer(job.id); },
    ondragstart: (e) => {
      e.dataTransfer.setData('application/json', JSON.stringify(assignment ? { kind: 'assignment', id: assignment.id } : { kind: 'job', jobId: job.id }));
      e.dataTransfer.effectAllowed = 'move';
      card.classList.add('dragging');
    },
    ondragend: () => card.classList.remove('dragging'),
  });
  const stageName = typeof job.stage === 'string' ? job.stage : job.stage.name;
  const onHold = job.onHold;
  card.append(
    el('div', { class: 'top' }, el('span', {}, job.number), assignment ? el('span', { class: 'when' }, `${fmtTime(new Date(assignment.windowStart))}–${fmtTime(new Date(assignment.windowEnd))}`) : null),
    el('div', { class: 'title', title: job.title }, job.title),
    el('div', { class: 'meta' },
      el('span', { class: 'chip' }, humanize(stageName)),
      onHold ? el('span', { class: 'chip hold' }, 'on hold') : null,
      slaInfo(job) ? el('span', { class: `chip sla ${slaInfo(job).cls}`, title: `SLA due ${fmtDateTime(slaInfo(job).due)}` }, slaInfo(job).text) : null,
      assignment && assignment.status !== 'scheduled' ? el('span', { class: `chip status-${assignment.status}` }, humanize(assignment.status)) : null,
      !assignment && job.jobType ? el('span', {}, humanize(job.jobType)) : null,
    ),
  );
  if (!assignment) {
    card.append(el('button', {
      class: 'small book', type: 'button',
      onclick: (e) => { e.stopPropagation(); openBooking(job, state.crews[0]?.id, new Date()); },
    }, 'Book…'));
  }
  return card;
}

function renderQueue() {
  const list = $('#queue');
  const jobs = state.urgent ? [...state.queue].sort(byUrgency) : state.queue;
  list.replaceChildren(...jobs.map((j) => jobCard(j)));
  if (!state.queue.length) list.append(el('li', { class: 'muted' }, 'Nothing waiting for a crew.'));
  if (state.queueMore) list.append(el('li', { class: 'muted' }, `Showing ${state.queue.length} of more. Narrow the search to see the rest.`));
  $('#queue-count').textContent = `(${state.queue.length}${state.queueMore ? '+' : ''})`;
}

function renderBoard() {
  const board = $('#board');
  board.style.gridTemplateColumns = `200px repeat(7, minmax(120px, 1fr))`;
  const days = Array.from({ length: 7 }, (_, i) => addDays(state.weekStart, i));
  const today = new Date();
  const nodes = [el('div', { class: 'head' }, 'Crew')];
  for (const d of days) nodes.push(el('div', { class: `head${sameDay(d, today) ? ' today' : ''}` }, fmtDay(d)));

  if (!state.crews.length) {
    board.replaceChildren(...nodes, el('div', { class: 'empty-board', style: 'grid-column: 1 / -1' }, el('span', {}, 'No active crews yet. ', el('a', { href: '/setup/#crews' }, 'Add crews in Setup'), '.')));
    return;
  }
  for (const crew of state.crews) {
    nodes.push(el('div', { class: 'crew' },
      crew.name,
      crew.orgId !== utilityOrgId() ? el('span', { class: 'badge' }, 'contractor') : null,
      el('small', {}, [crew.department ?? 'any dept', `${crew.members.length} member${crew.members.length === 1 ? '' : 's'}`].join(' · ')),
    ));
    for (const d of days) {
      const cell = el('div', {
        class: `cell${d.getDay() === 0 || d.getDay() === 6 ? ' weekend' : ''}`,
        dataset: { crewId: crew.id, date: ymd(d) },
        ondragover: (e) => { e.preventDefault(); cell.classList.add('drop'); },
        ondragleave: () => cell.classList.remove('drop'),
        ondrop: (e) => { cell.classList.remove('drop'); onDrop(e, crew.id, d); },
      });
      const items = state.items
        .filter((i) => i.crewId === crew.id && sameDay(new Date(i.windowStart), d) && matchesSearch(i.job))
        .sort((a, b) => a.windowStart.localeCompare(b.windowStart));
      for (const i of items) cell.append(jobCard(i.job, { assignment: i }));
      if (items.filter((i) => i.status === 'scheduled').length >= 2) {
        cell.append(el('button', { type: 'button', class: 'route-btn', title: 'Suggest an order for this day that cuts travel', onclick: () => openRoute(crew, d) }, 'Route'));
      }
      nodes.push(cell);
    }
  }
  board.replaceChildren(...nodes);
}

// The internal org is whichever org most crews belong to; contractor crews get a badge.
function utilityOrgId() {
  const counts = {};
  for (const c of state.crews) counts[c.orgId] = (counts[c.orgId] ?? 0) + 1;
  return Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0];
}

// Read from the theme each time markers are drawn, so the map follows light/dark.
const cssVar = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
const PRIORITY_COLORS = new Proxy({}, { get: (_, k) => (['emergency', 'high', 'normal', 'low'].includes(k) ? cssVar(`--${k}`) : undefined) });

function centroid(geom) {
  if (!geom) return null;
  const flat = [];
  const walk = (c) => (typeof c[0] === 'number' ? flat.push(c) : c.forEach(walk));
  walk(geom.coordinates);
  if (!flat.length) return null;
  const lon = flat.reduce((s, p) => s + p[0], 0) / flat.length;
  const lat = flat.reduce((s, p) => s + p[1], 0) / flat.length;
  return [lat, lon];
}

function renderMap() {
  if (!window.L) return; // Leaflet failed to load: the board still works
  if (!state.map) {
    state.map = L.map('map', { zoomControl: true }).setView([39.5, -98.35], 4);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap contributors',
    }).addTo(state.map);
    state.markers = L.layerGroup().addTo(state.map);
  }
  state.markers.clearLayers();
  const points = [];
  const add = (job, scheduled, label) => {
    const at = centroid(job.location);
    if (!at) return;
    points.push(at);
    const color = PRIORITY_COLORS[job.priority] ?? PRIORITY_COLORS.normal;
    const m = L.circleMarker(at, {
      radius: job.id === state.selectedJobId ? 10 : 7,
      color, weight: 3, fillColor: scheduled ? color : cssVar('--panel'), fillOpacity: 0.95,
    });
    m.bindTooltip(`${job.number} · ${job.title}${label ? ` · ${label}` : ''}`);
    m.on('click', () => openDrawer(job.id));
    state.markers.addLayer(m);
  };
  for (const j of state.queue) add(j, false, 'unscheduled');
  for (const i of state.items) if (matchesSearch(i.job)) add(i.job, true, i.crew.name);
  if (points.length && !state.fitted) {
    state.map.fitBounds(points, { padding: [30, 30], maxZoom: 13 });
    state.fitted = true;
  }
  setTimeout(() => state.map.invalidateSize(), 0);
}

// ---------------------------------------------------------------------------
// Scheduling actions
// ---------------------------------------------------------------------------

async function onDrop(e, crewId, day) {
  e.preventDefault();
  let payload;
  try { payload = JSON.parse(e.dataTransfer.getData('application/json')); } catch { return; }
  if (payload.kind === 'job') {
    const job = state.queue.find((j) => j.id === payload.jobId);
    if (job) openBooking(job, crewId, day);
    return;
  }
  if (payload.kind === 'assignment') {
    const item = state.items.find((i) => i.id === payload.id);
    if (!item) return;
    const start = new Date(item.windowStart);
    const end = new Date(item.windowEnd);
    const newStart = new Date(day.getFullYear(), day.getMonth(), day.getDate(), start.getHours(), start.getMinutes());
    const newEnd = new Date(newStart.getTime() + (end - start));
    const body = { windowStart: newStart.toISOString(), windowEnd: newEnd.toISOString() };
    if (crewId !== item.crewId) body.crewId = crewId;
    if (body.windowStart === item.windowStart && !body.crewId) return;
    try {
      const send = (extra = {}) => api('PATCH', `/assignments/${item.id}`, { ...body, ...extra }, { 'if-match': `"${item.version}"` });
      let res;
      try {
        res = await send();
      } catch (err) {
        if (err.body?.code !== 'org_mismatch' || !(await confirmOrgMove(item.job, crewId))) throw err;
        res = await send({ reassignOrg: true });
      }
      toast(`Moved ${item.job.number}`);
      warnConflicts(res.data.conflicts);
    } catch (err) {
      if (err.status === 412) toast('Someone else changed that booking. Reloaded the board.', 'warn');
      else if (err.body?.code !== 'org_mismatch') toast(`Could not move ${item.job.number}: ${describeError(err)}`, 'err');
    }
    await load();
  }
}

/** The job is with one company and the crew is another's: ask before moving the job over. */
async function confirmOrgMove(job, crewId) {
  const crew = state.crews.find((c) => c.id === crewId);
  state.orgs ??= await api('GET', '/orgs').then((r) => r.data.items).catch(() => []);
  const org = state.orgs.find((o) => o.id === crew?.orgId)?.name ?? "the crew's company";
  return confirm(`${job.number} is with another company. Move it to ${org}? They'll see it and can work it; the other company no longer will.`);
}

function warnConflicts(conflicts) {
  if (conflicts?.length) toast(`Heads-up: crew is double-booked with ${conflicts.map((c) => c.jobNumber).join(', ')}`, 'warn');
}

function openBooking(job, crewId, day) {
  const dialog = $('#book-dialog');
  const form = $('#book-form');
  $('#book-job').textContent = `${job.number} · ${job.title}`;
  $('#book-error').textContent = '';
  form.crewId.replaceChildren(...state.crews.map((c) => el('option', { value: c.id, selected: c.id === crewId }, c.name)));
  form.date.value = ymd(day);
  form.notes.value = '';
  form.onsubmit = async (e) => {
    if (e.submitter?.value !== 'ok') return;
    e.preventDefault();
    const [y, mo, d] = form.date.value.split('-').map(Number);
    const [h, mi] = form.start.value.split(':').map(Number);
    const start = new Date(y, mo - 1, d, h, mi);
    const end = new Date(start.getTime() + Number(form.hours.value) * 3_600_000);
    $('#book-submit').disabled = true;
    try {
      const book = (extra = {}) => api('POST', `/jobs/${job.id}/assignments`, {
        crewId: form.crewId.value,
        windowStart: start.toISOString(),
        windowEnd: end.toISOString(),
        estimatedMinutes: Math.round(Number(form.hours.value) * 60),
        notes: form.notes.value || null,
        ...extra,
      }, { 'idempotency-key': crypto.randomUUID() });
      let data;
      try {
        ({ data } = await book());
      } catch (err) {
        if (err.body?.code !== 'org_mismatch' || !(await confirmOrgMove(job, form.crewId.value))) throw err;
        ({ data } = await book({ reassignOrg: true }));
      }
      dialog.close();
      toast(`Booked ${job.number}`);
      warnConflicts(data.conflicts);
      if (start < state.weekStart || start >= addDays(state.weekStart, 7)) state.weekStart = startOfWeek(start);
      await load();
      if (state.selectedJobId === job.id && !$('#drawer').hidden) openDrawer(job.id);
    } catch (err) {
      $('#book-error').textContent = err.body?.code === 'org_mismatch'
        ? 'Not booked: the job stays with its current company. Pick one of their crews, or book again and move it.'
        : describeError(err);
    } finally {
      $('#book-submit').disabled = false;
    }
  };
  dialog.showModal();
}

// ---------------------------------------------------------------------------
// Route ordering for one crew's day
// ---------------------------------------------------------------------------

async function openRoute(crew, day) {
  const dialog = $('#route-dialog');
  const from = new Date(day.getFullYear(), day.getMonth(), day.getDate());
  const range = { from: from.toISOString(), to: addDays(from, 1).toISOString() };
  $('#route-title').textContent = `${crew.name} · ${fmtDay(day)}`;
  $('#route-error').textContent = '';
  $('#route-summary').textContent = 'Working out the shortest order…';
  $('#route-list').replaceChildren();
  $('#route-apply').disabled = true;
  dialog.showModal();
  let route;
  try {
    route = (await api('GET', `/crews/${crew.id}/route?from=${encodeURIComponent(range.from)}&to=${encodeURIComponent(range.to)}`)).data;
  } catch (err) {
    $('#route-summary').textContent = '';
    $('#route-error').textContent = describeError(err);
    return;
  }
  const { current, suggested } = route;
  $('#route-summary').textContent = route.changed
    ? `Suggested order: about ${suggested.km} km between jobs instead of ${current.km} km (${route.savedKm} km less).`
    : `This day is already in the shortest order we can find (about ${current.km} km between jobs).`;
  const wasAt = new Map(current.stops.map((s) => [s.assignmentId, s.position]));
  $('#route-list').replaceChildren(...suggested.stops.map((s) => el('li', { class: s.status === 'scheduled' ? '' : 'fixed' },
    el('span', { class: 'stop' }, `${s.number} · ${s.title}`),
    el('span', { class: 'muted small' }, [
      s.status === 'scheduled' ? null : `${humanize(s.status)}, stays first`,
      s.location ? (s.legKm === null ? 'start' : `${s.legKm} km from previous`) : 'no location, goes last',
      wasAt.get(s.assignmentId) !== s.position ? `was #${wasAt.get(s.assignmentId)}` : null,
    ].filter(Boolean).join(' · ')))));
  $('#route-apply').disabled = !route.changed;
  $('#route-form').onsubmit = async (e) => {
    if (e.submitter?.value !== 'ok') return;
    e.preventDefault();
    $('#route-apply').disabled = true;
    try {
      const order = suggested.stops.filter((s) => s.status === 'scheduled').map((s) => s.assignmentId);
      const { data } = await api('POST', `/crews/${crew.id}/route/apply`, { ...range, order });
      dialog.close();
      toast(`${crew.name}: ${data.moved} booking${data.moved === 1 ? '' : 's'} re-timed into route order`);
      await load();
    } catch (err) {
      $('#route-error').textContent = err.body?.code === 'route_changed' ? 'The day changed since this was worked out. Close and open Route again.' : describeError(err);
      $('#route-apply').disabled = false;
    }
  };
}

// ---------------------------------------------------------------------------
// Job drawer
// ---------------------------------------------------------------------------

async function openDrawer(jobId) {
  state.selectedJobId = jobId;
  setJobParam(jobId);
  render();
  const drawer = $('#drawer');
  drawer.hidden = false;
  const body = $('#drawer-body');
  body.replaceChildren(el('p', { class: 'muted' }, 'Loading…'));
  try {
    const [{ data: job }, { data: asg }, usage, history] = await Promise.all([
      api('GET', `/jobs/${jobId}?include=tasks,holds,transitions`),
      api('GET', `/jobs/${jobId}/assignments`),
      api('GET', `/jobs/${jobId}/usage`).then((r) => r.data.items).catch(() => []),
      api('GET', `/jobs/${jobId}/history?limit=500`).then((r) => r.data.events).catch(() => []),
    ]);
    const jt = await jobTypeOf(job.jobType);
    const schema = jt?.customFieldSchema;
    $('#drawer-title').textContent = `${job.number}`;
    const crewName = (id) => state.crews.find((c) => c.id === id)?.name ?? id;
    const openHolds = job.holds.filter((h) => h.open);
    body.replaceChildren(
      el('div', {},
        el('h3', {}, job.title),
        el('dl', { class: 'kv' },
          el('dt', {}, 'Type'), el('dd', {}, humanize(job.jobType)),
          el('dt', {}, 'Stage'), el('dd', {}, `${job.stage.name}${job.stage.department ? ` (${job.stage.department})` : ''}`),
          el('dt', {}, 'Priority'), el('dd', {}, job.priority),
          el('dt', {}, 'SLA due'), el('dd', {}, job.stage.slaDueAt ? `${fmtDateTime(job.stage.slaDueAt)} (${slaInfo(job).text})` : '—'),
          el('dt', {}, 'Address'), el('dd', {}, addressText(job.address) || '—'),
          el('dt', {}, 'External'), el('dd', {}, job.externalRefs.map((r) => `${r.system}:${r.externalId}`).join(', ') || '—'),
        ),
        job.description ? el('p', { class: 'job-description' }, job.description) : null,
      ),
      detailsSection(job, jt),
      section('Crew bookings', asg.items.length
        ? el('ul', { class: 'list' }, asg.items.map((a) => el('li', {},
          `${crewName(a.crewId)} · ${new Date(a.windowStart).toLocaleString()} → ${fmtTime(new Date(a.windowEnd))} · ${humanize(a.status)} `,
          ['scheduled', 'en_route'].includes(a.status)
            ? el('button', { class: 'small', type: 'button', onclick: () => cancelAssignment(a, job.id) }, 'Cancel booking')
            : null,
        )))
        : el('p', { class: 'muted' }, 'Not booked yet. Drag it onto a crew and day, or use Book….'),
        el('button', { class: 'small', type: 'button', style: 'margin-top:6px', onclick: () => openBooking(job, state.crews[0]?.id, new Date()) }, 'Book…')),
      section('Next steps', job.transitions.length
        ? el('div', { style: 'display:grid;gap:6px' }, job.transitions.map((t) => {
          const onlyInput = !!fieldsStepNeeds(t);
          const canRun = t.allowed || onlyInput;
          return el('div', { class: `transition${t.allowed ? ' allowed' : ''}` },
            el('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:8px' },
              el('strong', {}, t.name),
              canRun ? el('button', { class: 'small primary', type: 'button', onclick: () => runTransition(job, t, schema) }, onlyInput ? `${t.name}…` : t.name) : el('span', { class: 'muted' }, 'Blocked'),
            ),
            onlyInput ? el('p', { class: 'muted small' }, t.failures.map((f) => failureText(f, schema)).join('; ')) : null,
            canRun ? null : el('ul', { class: 'why' }, t.failures.map((f) => el('li', {}, failureText(f, schema)))),
          );
        }))
        : el('p', { class: 'muted' }, 'This job is finished.')),
      section(`Open holds (${openHolds.length})`, openHolds.length
        ? el('ul', { class: 'list' }, openHolds.map((h) => el('li', {},
          `${humanize(h.type)}${h.reason ? `: ${h.reason}` : ''} `,
          el('button', { class: 'small', type: 'button', onclick: () => clearHold(job, h) }, 'Clear hold'))))
        : el('p', { class: 'muted' }, 'None'),
        holdForm(job)),
      usageSection(job, usage),
      historySection(history),
      section(`Tasks (${job.tasks.filter((t) => t.status === 'open' || t.status === 'in_progress').length} open)`, job.tasks.length
        ? el('ul', { class: 'list' }, job.tasks.map((t) => el('li', {},
          `[${humanize(t.status)}] ${t.title} · ${t.department} `,
          ...taskButtons(job, t))))
        : el('p', { class: 'muted' }, 'None')),
    );
    // Full job page and the job's notes thread (shared with the field app).
    body.prepend(el('p', { class: 'drawer-links' }, el('a', { href: `/workorders/#job=${job.id}` }, 'Open full job page →')));
    const notesBox = el('div', { class: 'section' });
    body.append(notesBox);
    mountComments(notesBox, { jobId: job.id, me: state.me, fetchJson: async (path) => (await api('GET', path)).data });
  } catch (err) {
    body.replaceChildren(el('p', { class: 'error' }, describeError(err)));
  }
}

function usageSection(job, usage) {
  const waiting = usage.filter((u) => u.status === 'submitted');
  const canReview = REVIEWERS.includes(state.me?.role);
  const review = async (u, decision) => {
    let note = null;
    if (decision === 'reject') {
      note = prompt(`Why is ${humanize(u.code)} × ${u.quantity} rejected? The person who entered it sees this.`);
      if (!note?.trim()) return;
    }
    try {
      await api('POST', `/usage/${u.id}/review`, { decision, note });
      toast(`${humanize(u.code)} ${decision === 'approve' ? 'approved' : 'rejected'}`);
    } catch (err) { toast(describeError(err), 'err'); }
    await Promise.all([refreshReviewCount(), openDrawer(job.id)]);
  };
  return section(`Time & materials (${usage.length}${waiting.length ? `, ${waiting.length} to review` : ''})`, usage.length
    ? el('ul', { class: 'list' }, usage.map((u) => el('li', {},
      `${u.workDate} · ${humanize(u.code)} × ${u.quantity} ${u.unit}${u.worker ? ` · ${u.worker}` : ''} · `,
      el('span', { class: u.status === 'rejected' ? 'bad' : u.status === 'approved' ? 'ok' : 'muted' }, humanize(u.status)),
      u.reviewNote ? el('span', { class: 'muted' }, ` (${u.reviewNote})`) : null,
      canReview && u.status === 'submitted' ? el('span', {}, ' ',
        el('button', { class: 'small primary', type: 'button', onclick: () => review(u, 'approve') }, 'Approve'), ' ',
        el('button', { class: 'small', type: 'button', onclick: () => review(u, 'reject') }, 'Reject…')) : null,
      canReview && u.status === 'approved' ? el('span', {}, ' ', el('button', { class: 'small', type: 'button', onclick: () => review(u, 'reject') }, 'Reopen for review…')) : null)))
    : el('p', { class: 'muted' }, 'None recorded.'));
}

function historySection(events) {
  const describe = (e) => {
    const d = e.data ?? {};
    switch (e.type) {
      case 'job.stage_changed': return `${humanize(d.transition ?? 'moved')}: ${humanize(d.from?.name ?? d.from ?? '')} → ${humanize(d.to?.name ?? d.to ?? '')}`;
      case 'job.created': return 'Created';
      case 'job.updated': return `Edited ${Object.keys(d.changes ?? {}).map(humanize).join(', ')}`;
      case 'hold.added': return `Hold added: ${humanize(d.hold?.type)}${d.hold?.reason ? ` (${d.hold.reason})` : ''}`;
      case 'hold.cleared': return `Hold cleared: ${humanize(d.hold?.type)}`;
      default: return humanize(e.type.replace('.', ' '));
    }
  };
  const recent = events.slice(-15).reverse();
  return el('details', { class: 'section history' },
    el('summary', {}, el('h3', { style: 'display:inline' }, `History (${events.length})`)),
    recent.length ? el('ul', { class: 'list' }, recent.map((e) => el('li', {},
      el('span', { class: 'muted small' }, `${fmtDateTime(e.time)} · ${e.data?.actor?.name ?? 'system'}: `), describe(e))))
      : el('p', { class: 'muted' }, 'Nothing yet.'));
}

function section(title, content) {
  return el('div', { class: 'section' }, el('h3', {}, title), content);
}

function holdForm(job) {
  // Known types first (workflow guards match on the exact key); a new key is still allowed for one-offs.
  const KNOWN = ['locate_pending', 'permit_pending', 'customer_unavailable', 'no_access', 'material_backorder', 'weather', 'safety_issue', 'needs_engineering', 'other'];
  const type = el('input', { name: 'type', list: 'hold-types', placeholder: 'Pick or type a hold type', required: true, pattern: '[a-z][a-z0-9_ ]*', 'aria-label': 'Hold type' });
  if (!document.getElementById('hold-types')) document.body.append(el('datalist', { id: 'hold-types' }, ...KNOWN.map((k) => el('option', { value: k }, humanize(k)))));
  const reason = el('input', { name: 'reason', placeholder: 'reason (optional)', 'aria-label': 'Hold reason' });
  return el('form', {
    class: 'hold-form',
    onsubmit: async (e) => {
      e.preventDefault();
      const t = type.value.trim().toLowerCase().replace(/\s+/g, '_');
      try {
        await api('POST', `/jobs/${job.id}/holds`, { type: t, reason: reason.value.trim() || null });
        toast(`${job.number}: hold added`);
      } catch (err) { toast(describeError(err), 'err'); }
      await Promise.all([load(), openDrawer(job.id)]);
    },
  }, type, reason, el('button', { class: 'small', type: 'submit' }, 'Put on hold'));
}

async function clearHold(job, h) {
  try {
    await api('POST', `/jobs/${job.id}/holds/clear`, { holdIds: [h.id] });
    toast(`${job.number}: hold cleared`);
  } catch (err) { toast(describeError(err), 'err'); }
  await Promise.all([load(), openDrawer(job.id)]);
}

function taskButtons(job, t) {
  const next = { open: [['in_progress', 'Start task'], ['done', 'Mark done']], in_progress: [['done', 'Mark done'], ['open', 'Reopen task']], done: [['open', 'Reopen task']] }[t.status] ?? [];
  return next.map(([status, label]) => el('button', { class: 'small', type: 'button', onclick: () => setTaskStatus(job, t, status) }, label));
}

async function setTaskStatus(job, t, status) {
  try {
    await api('PATCH', `/tasks/${t.id}`, { status }, { 'if-match': `"${t.version}"` });
  } catch (err) {
    toast(err.status === 412 ? 'That task changed. Showing the latest.' : describeError(err), err.status === 412 ? 'warn' : 'err');
  }
  await openDrawer(job.id);
}

function setJobParam(id) {
  const url = new URL(location.href);
  if (id) url.searchParams.set('job', id); else url.searchParams.delete('job');
  history.replaceState(null, '', url);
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
    toast(err.status === 412 ? 'The job changed since you opened it. Showing the latest.' : describeError(err), 'err');
  }
  await Promise.all([load(), openDrawer(job.id)]);
}

/** The job type's own fields (customData): what's filled in, and an Edit form for all of them. */
function detailsSection(job, jt) {
  const specs = jt ? fieldsFromSchema(jt.customFieldSchema) : [];
  const filled = specs.filter((f) => job.customData[f.name] !== undefined && job.customData[f.name] !== null && job.customData[f.name] !== '');
  const show = (f, v) => (f.type === 'boolean' ? (v ? 'Yes' : 'No') : f.type === 'enum' ? humanize(String(v))
    : f.type === 'datetime' ? fmtDateTime(v) : Array.isArray(v) || typeof v === 'object' ? `${Array.isArray(v) ? v.length : 1} item(s)` : String(v));
  return section('Job details', el('div', {},
    filled.length
      ? el('dl', { class: 'kv' }, ...filled.flatMap((f) => [el('dt', {}, f.label), el('dd', {}, show(f, job.customData[f.name]))]))
      : el('p', { class: 'muted' }, specs.length ? 'Nothing filled in yet.' : 'This job type has no extra fields.'),
    specs.length ? el('button', { class: 'small', type: 'button', onclick: () => editDetails(job, specs) }, 'Edit details…') : null));
}

async function editDetails(job, specs) {
  const values = await askFields(`${job.number}: details`, specs.map((f) => ({ ...f, required: false })), { initial: job.customData, okLabel: 'Save' });
  if (!values) return;
  // Merge patch: fields that were emptied are removed.
  const patch = { ...values };
  for (const f of specs) if (!(f.name in values) && job.customData[f.name] !== undefined) patch[f.name] = null;
  try {
    await api('PATCH', `/jobs/${job.id}`, { customData: patch }, { 'if-match': `"${job.version}"` });
    toast(`${job.number}: details saved`);
  } catch (err) {
    toast(err.status === 412 ? 'The job changed since you opened it. Showing the latest.' : describeError(err), 'err');
  }
  await Promise.all([load(), openDrawer(job.id)]);
}

async function cancelAssignment(a, jobId) {
  if (!confirm('Cancel this crew booking?')) return;
  try {
    await api('PATCH', `/assignments/${a.id}`, { status: 'cancelled' }, { 'if-match': `"${a.version}"` });
    toast('Booking cancelled');
  } catch (err) {
    toast(describeError(err), 'err');
  }
  await Promise.all([load(), openDrawer(jobId)]);
}

// ---------------------------------------------------------------------------
// Live refresh via the change feed (falls back to polling without events:read)
// ---------------------------------------------------------------------------

async function watchChanges() {
  const canFeed = state.me?.scopes.includes('events:read');
  for (;;) {
    await new Promise((r) => setTimeout(r, canFeed ? 5000 : 60000));
    if ($('#app').hidden || document.hidden) continue;
    try {
      if (!canFeed) { await load(); continue; }
      const types = 'job.*,assignment.*,hold.*,task.*,form.*,attachment.*,usage.*,crew.*';
      if (state.cursor === null) {
        state.cursor = (await api('GET', '/events/head')).data.sequence;
        continue;
      }
      const { data } = await api('GET', `/events?limit=1000&types=${types}&after=${state.cursor}`);
      if (data.events.length) {
        state.cursor = data.nextCursor;
        await load();
        if (data.events.some((e) => e.type.startsWith('usage.'))) refreshReviewCount();
        if (state.selectedJobId && data.events.some((e) => e.subject === state.selectedJobId || e.data?.job?.id === state.selectedJobId) && !$('#drawer').hidden) openDrawer(state.selectedJobId);
      }
    } catch { /* transient; try again next tick */ }
  }
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// New job (a call from a customer, the NOC, a crew)
// ---------------------------------------------------------------------------

async function newJob() {
  const dialog = $('#new-job-dialog');
  const form = $('#new-job-form');
  if (dialog.open) return;
  form.reset();
  $('#new-job-error').textContent = '';
  let types;
  try {
    types = (await api('GET', '/job-types')).data.items.filter((t) => t.active);
  } catch (err) {
    toast(describeError(err), 'err');
    return;
  }
  if (!types.length) { toast('No job types yet: add one under Workflows → Job types.', 'warn'); return; }
  form.jobType.replaceChildren(...types.map((t) => el('option', { value: t.key }, t.name)));
  let specs = [];
  const showFields = () => {
    const jt = types.find((t) => t.key === form.jobType.value);
    specs = fieldsFromSchema(jt?.customFieldSchema ?? {}).map((f) => ({ ...f, required: false }));
    $('#new-job-fields-box').hidden = !specs.length;
    $('#new-job-fields').replaceChildren(...specs.map((f) => fieldControl(f)));
  };
  form.jobType.onchange = showFields;
  showFields();

  // A small map to drop the pin on.
  let point = null;
  dialog.showModal();
  if (window.L) {
    // Start where the work is: around the jobs on the board, else the US.
    const pts = [...state.queue, ...state.items.map((i) => i.job)].map((j) => centroid(j?.location)).filter(Boolean);
    if (!state.pickMap) {
      state.pickMap = L.map('pick-map');
      L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; OpenStreetMap contributors' }).addTo(state.pickMap);
    }
    setTimeout(() => {
      state.pickMap.invalidateSize();
      if (pts.length > 1) state.pickMap.fitBounds(pts, { padding: [20, 20], maxZoom: 13 });
      else if (pts.length) state.pickMap.setView(pts[0], 12);
      else state.pickMap.setView([39.5, -98.35], 4);
    }, 30);
    state.pickMarker?.remove();
    state.pickMarker = null;
    state.pickMap.off('click');
    state.pickMap.on('click', (e) => {
      point = { type: 'Point', coordinates: [Number(e.latlng.lng.toFixed(6)), Number(e.latlng.lat.toFixed(6))] };
      state.pickMarker ??= L.marker(e.latlng).addTo(state.pickMap);
      state.pickMarker.setLatLng(e.latlng);
      $('#pick-hint').textContent = `Pinned at ${e.latlng.lat.toFixed(5)}, ${e.latlng.lng.toFixed(5)}. Click again to move it.`;
    });
  } else {
    $('#pick-map').hidden = true;
  }
  $('#pick-hint').textContent = "Click the map to place the job (needed for routing and the field app's directions).";

  form.onsubmit = async (e) => {
    if (e.submitter?.value !== 'ok') return;
    e.preventDefault();
    let customData;
    try { customData = readFields(form, specs); } catch (err) { $('#new-job-error').textContent = err.message; return; }
    const address = Object.fromEntries(['line1', 'city', 'state'].map((k) => [k, form[k].value.trim()]).filter(([, v]) => v));
    const body = {
      jobType: form.jobType.value, title: form.title.value.trim(), description: form.description.value.trim() || null,
      ...(form.priority.value ? { priority: form.priority.value } : {}),
      ...(Object.keys(address).length ? { address } : {}), ...(point ? { location: point } : {}),
      ...(Object.keys(customData).length ? { customData } : {}),
    };
    try {
      const { data: job } = await api('POST', '/jobs', body, { 'idempotency-key': crypto.randomUUID() });
      dialog.close();
      toast(`Created ${job.number}${point ? '' : ' (no map location yet)'}`, point ? '' : 'warn');
      await load();
      openDrawer(job.id);
    } catch (err) {
      $('#new-job-error').textContent = describeError(err);
    }
  };
}

// ---------------------------------------------------------------------------
// Time & materials review
// ---------------------------------------------------------------------------

const REVIEWERS = ['admin', 'dispatcher', 'department_lead'];

async function refreshReviewCount() {
  if (!REVIEWERS.includes(state.me?.role)) return;
  try {
    const { data } = await api('GET', '/usage?status=submitted&limit=1000');
    state.review = data.items;
    $('#review-link').hidden = !data.items.length;
    $('#review-count').textContent = data.items.length >= 1000 ? '999+' : String(data.items.length);
  } catch { /* the badge is a convenience */ }
}

function openReview() {
  const rows = state.review ?? [];
  const crewName = (id) => state.crews.find((c) => c.id === id)?.name;
  $('#review-all').checked = false;
  $('#review-rows').replaceChildren(...(rows.length ? rows.map((u) => el('tr', {},
    el('td', {}, el('input', { type: 'checkbox', value: u.id, 'aria-label': `Select ${u.jobNumber} ${u.code}` })),
    el('td', {}, el('button', { type: 'button', class: 'link', onclick: () => { $('#review-dialog').close(); openDrawer(u.jobId); } }, u.jobNumber)),
    el('td', {}, u.workDate),
    el('td', {}, `${humanize(u.code)}`, el('div', { class: 'muted small' }, humanize(u.kind))),
    el('td', { class: 'num' }, `${u.quantity} ${u.unit}`),
    el('td', {}, u.worker ?? crewName(u.crewId) ?? '—'),
    el('td', {}, u.notes ?? ''),
  )) : [el('tr', {}, el('td', { colspan: 7, class: 'muted' }, 'Nothing waiting for review.'))]));
  $('#review-dialog').showModal();
}

async function reviewSelected(decision) {
  const ids = [...$('#review-rows').querySelectorAll('input:checked')].map((i) => i.value);
  if (!ids.length) { toast('Select entries first', 'warn'); return; }
  let note = null;
  if (decision === 'reject') {
    note = prompt(`Why are these ${ids.length} entries rejected? The person who entered them sees this note.`);
    if (!note?.trim()) return;
  }
  try {
    const { data } = await api('POST', '/usage/review', { ids, decision, note });
    const failed = data.results.filter((r) => r.error);
    toast(`${ids.length - failed.length} ${decision === 'approve' ? 'approved' : 'rejected'}${failed.length ? `, ${failed.length} not: ${failed[0].error.detail}` : ''}`, failed.length ? 'warn' : '');
  } catch (err) {
    toast(describeError(err), 'err');
  }
  await refreshReviewCount();
  openReview();
}

async function onReady(me) {
  state.me = me;
  $('#new-job').hidden = !me.scopes.includes('jobs:write');
  refreshReviewCount();
  try {
    const depts = (await api('GET', '/departments')).data.items;
    $('#dept').replaceChildren(el('option', { value: '' }, 'All'), ...depts.map((d) => el('option', { value: d.key }, d.name)));
  } catch { /* optional */ }
  await load().catch((err) => toast(describeError(err), 'err'));
  const linked = new URLSearchParams(location.search).get('job');
  if (linked) openDrawer(linked);
  watchChanges();
}

$('#refresh').addEventListener('click', () => { load(); refreshReviewCount(); });
$('#new-job').addEventListener('click', newJob);
$('#review-link').addEventListener('click', (e) => { e.preventDefault(); openReview(); });
$('#review-approve').addEventListener('click', () => reviewSelected('approve'));
$('#review-reject').addEventListener('click', () => reviewSelected('reject'));
$('#review-all').addEventListener('change', (e) => { for (const i of $('#review-rows').querySelectorAll('input[type=checkbox]')) i.checked = e.target.checked; });
$('#prev').addEventListener('click', () => { state.weekStart = addDays(state.weekStart, -7); load(); });
$('#next').addEventListener('click', () => { state.weekStart = addDays(state.weekStart, 7); load(); });
$('#today').addEventListener('click', () => { state.weekStart = startOfWeek(new Date()); load(); });
$('#dept').addEventListener('change', (e) => { state.dept = e.target.value; load(); });
let searchTimer;
$('#search').addEventListener('input', (e) => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { state.q = e.target.value.trim(); load(); }, 250);
});
$('#drawer-close').addEventListener('click', () => { $('#drawer').hidden = true; state.selectedJobId = null; setJobParam(null); render(); });
$('#sort-urgent').addEventListener('change', (e) => { state.urgent = e.target.checked; renderQueue(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#drawer').hidden && !$('#book-dialog').open) $('#drawer-close').click(); });

startApp({
  onReady,
  allow: (me) => (['admin', 'dispatcher', 'department_lead', 'read_only'].includes(me.role)
    ? null : 'The dispatch board is for dispatchers and department leads. Field techs and contractors: use the Field app.'),
});
