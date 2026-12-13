// Field app: one phone-friendly page for every field technician, in-house or contractor.
// Today's bookings first, alerts, directions, and the evidence a job still needs, over the public API.
// The API scopes everything to the caller, so this page never filters for security, only for display.
import { addressText as postal } from '/shared/app.js';
import { $, api, describeError, el, fmtDateTime, humanize, startApp, toast } from '/shared/app.js';
import * as offline from './offline.js';
import { askFields, failureText, fieldsFromSchema, fieldsStepNeeds, stepFieldSpecs } from '/shared/fields.js';
import { mountComments } from '/shared/comments.js';
import { BOOKING_FLOW, missingEvidence, myBooking, myTransitions, nextStep, nowCard } from './flow.js';
import { checklistBlock, myDepartments, setTask, withQueuedTicks } from './checklist.js';
import { downscaleImage, fileList, initViewer, photoGrid, photoItems, releaseBlobs } from './gallery.js';
import { askWithDraft, clearDraft, draftKey, draftsFor, pruneDrafts, viewSubmission } from './drafts.js';
import { directionsUrl, renderTodayMap } from './today-map.js';

const state = {
  me: null,
  jobs: [], // every job on this page: my bookings' jobs and other open jobs
  openJobs: [], // open jobs for me that my crews are not booked on
  bookings: [], // my crews' bookings, yesterday .. +8 days
  codes: [],
  crews: [], // every crew I can see (for crew names on bookings)
  myCrews: [], // from /me/work: crews I belong to (all my company's crews for a contractor who is on none)
  alerts: { unread: 0, items: [] },
  selectedJobId: null,
  filter: '',
  stageFilter: '',
  updatedAt: 0,
  lastSync: offline.status().lastSync,
  stale: false, // true while showing what this phone cached because there is no signal
};
let openSeq = 0;
const POLL_MS = 60_000;
const DAY = 86_400_000;

// The phone's own calendar date (not UTC: in the evening UTC is already tomorrow).
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const IMAGE_OR_DOC = 'image/jpeg,image/png,image/webp,image/heic,application/pdf';
const fmtTime = (iso) => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const dayStart = (offsetDays = 0) => { const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() + offsetDays); return d; };
const addressText = (job) => postal(job.address);
const isMobile = () => matchMedia('(max-width: 900px)').matches;

// ---------------------------------------------------------------------------
// Directions
// ---------------------------------------------------------------------------

function directionsLink(job, cls = 'btn') {
  const href = directionsUrl(job);
  return href ? el('a', { class: cls, href, target: '_blank', rel: 'noopener' }, 'Directions') : null;
}

// ---------------------------------------------------------------------------
// Lists
// ---------------------------------------------------------------------------

async function loadLists() {
  // The server works out "my" work: my crews, their bookings (with the full job and SLA clock) and other open jobs for me.
  const range = `from=${encodeURIComponent(dayStart(-1).toISOString())}&to=${encodeURIComponent(dayStart(9).toISOString())}`;
  const [work, crews] = await Promise.all([
    offline.cachedGet(`/me/work?${range}`, 'work'),
    offline.cachedGet('/crews?active=true', 'crews'),
  ]);
  state.stale = work.stale;
  state.crews = crews.data.items;
  state.myCrews = work.data.crews;
  state.bookings = withQueuedStatus(work.data.bookings);
  state.openJobs = work.data.openJobs;
  const byId = new Map([...state.bookings.map((b) => [b.job.id, b.job]), ...state.openJobs.map((j) => [j.id, j])]);
  state.jobs = [...byId.values()];
  renderAll();
  await renderUsageList();
  state.updatedAt = work.at;
  $('#updated').textContent = state.stale ? `No signal · showing ${fmtTime(new Date(work.at).toISOString())}` : `Updated ${fmtTime(new Date(work.at).toISOString())}`;
  $('#updated').classList.toggle('stale', state.stale);
  if (!state.stale) prefetchSoon();
}

/** The same requests openJob makes (same cache keys), so a job opens with no signal. */
function jobRequests(jobId, jobType) {
  return [
    [`/jobs/${jobId}?include=transitions,holds,tasks`, `job:${jobId}`],
    [`/jobs/${jobId}/dependencies`, `job:${jobId}:deps`],
    [`/jobs/${jobId}/assignments`, `job:${jobId}:asg`],
    [`/jobs/${jobId}/usage`, `job:${jobId}:usage`],
    [`/jobs/${jobId}/attachments`, `job:${jobId}:atts`],
    [`/jobs/${jobId}/forms`, `job:${jobId}:forms`],
    [`/jobs/${jobId}/history?limit=500`, `job:${jobId}:history`],
    [`/form-templates?jobType=${jobType}`, `templates:${jobType}`],
    [`/job-types/${jobType}`, `jobtype:${jobType}`],
  ];
}

let lastPrefetch = 0;
/**
 * With signal, save today's and tomorrow's booked jobs on the phone (at most every 10 minutes), so they open in a
 * dead zone even if the tech never opened them. Quietly stops at the first network error.
 */
async function prefetchSoon() {
  if (Date.now() - lastPrefetch < 10 * 60_000) return;
  lastPrefetch = Date.now();
  const until = dayStart(2).getTime();
  const jobs = state.bookings.filter((b) => b.status !== 'cancelled' && b.status !== 'completed' && Date.parse(b.windowStart) < until)
    .map((b) => b.job).filter((j, i, a) => a.findIndex((x) => x.id === j.id) === i).slice(0, 15);
  const seenTypes = new Set();
  try {
    for (const j of jobs) {
      const reqs = jobRequests(j.id, j.jobType).filter(([path]) => {
        if (!path.startsWith('/form-templates') && !path.startsWith('/job-types')) return true;
        if (seenTypes.has(path)) return false;
        seenTypes.add(path);
        return true;
      });
      await Promise.all(reqs.map(([path, key]) => offline.cachedGet(path, key).catch((err) => { if (err.offline) throw err; })));
    }
  } catch { /* lost signal part-way: what was saved stays saved */ }
}

/** Booking statuses tapped while offline show straight away, before the server has them. */
function withQueuedStatus(bookings) {
  const queued = new Map(offline.pending().filter((c) => c.type === 'updateAssignment').map((c) => [c.assignmentId, c.payload.status]));
  return bookings.map((b) => (queued.has(b.id) ? { ...b, status: queued.get(b.id), queued: true } : b));
}

function renderAll() {
  renderToday();
  renderUpcoming();
  renderJobs();
}

const jobOf = (b) => state.jobs.find((j) => j.id === b.jobId);

/** "Due in 3 h" / "Overdue 2 h" from job.stage.slaDueAt, or null when there is no clock running. */
function slaHint(job) {
  const due = typeof job?.stage === 'object' ? job.stage?.slaDueAt : null;
  if (!due) return null;
  const ms = new Date(due).getTime() - Date.now();
  const mins = Math.round(Math.abs(ms) / 60_000);
  const span = mins < 60 ? `${mins} min` : mins < 2880 ? `${Math.round(mins / 60)} h` : `${Math.round(mins / 1440)} d`;
  const cls = ms < 0 ? 'sla sla-over' : ms < 2 * 3_600_000 ? 'sla sla-soon' : 'sla';
  return el('span', { class: cls }, ms < 0 ? `Overdue ${span}` : `Due in ${span}`);
}

const stageName = (job) => (typeof job.stage === 'string' ? humanize(job.stage) : job.stage.name);

/** Not started / in progress / waiting on review, from the stage category (and review-ish stage names). */
function stageGroup(job) {
  const st = job.stage;
  if (typeof st !== 'object') return 'in_progress';
  if (/review|approv/i.test(`${st.key} ${st.name}`)) return 'review';
  return st.category === 'open' ? 'not_started' : 'in_progress';
}

/** The booking status flow: On my way, On site, Done. */
const FLOW = BOOKING_FLOW;

/** One card: tap the body to open the job; big button for the next step; Directions. */
function card({ job, window: w, booking, sub }) {
  const full = state.jobs.find((j) => j.id === job.id) ?? job;
  const flow = booking ? FLOW[booking.status] : null;
  return el('li', { class: `field-card prio-${job.priority}${booking?.status === 'completed' ? ' is-done' : ''}` },
    el('button', { type: 'button', class: 'card-main', 'aria-current': String(job.id === state.selectedJobId), onclick: () => openJob(job.id) },
      el('span', { class: 'top' }, el('span', {}, w ?? job.number), el('span', { class: 'muted' }, stageName(full))),
      el('span', { class: 'sub strong' }, `${job.number} · ${job.title}`),
      el('span', { class: 'sub' }, [humanize(job.jobType), addressText(job)].filter(Boolean).join(' · ')),
      sub ? el('span', { class: 'sub' }, sub) : null,
      job.onHold ? el('span', { class: 'sla sla-soon' }, 'On hold') : null,
      slaHint(full)),
    el('div', { class: 'card-actions' },
      flow ? el('button', { type: 'button', class: 'primary big', onclick: () => setBookingStatus(booking, flow.to, job.id) }, flow.label)
        : booking?.status === 'completed' ? el('span', { class: 'done-mark' }, 'Done ✓')
          : el('button', { type: 'button', class: 'primary big', onclick: () => openJob(job.id) }, 'Open job'),
      directionsLink(job)));
}

const bookingCard = (b, withDay, stop = null) => card({
  job: b.job,
  booking: b,
  window: `${withDay ? `${new Date(b.windowStart).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })} · ` : ''}${fmtTime(b.windowStart)}–${fmtTime(b.windowEnd)}`,
  sub: [stop, b.crew.name, b.queued ? `${humanize(b.status)} (waiting for signal)` : humanize(b.status)].filter(Boolean).join(' · '),
});

/** "Stop 2 of 4": a booking's place in its crew's day (bookings are in time order, which is the route order once dispatch applies one). */
function stopLabel(b, all) {
  const crewDay = all.filter((x) => x.crewId === b.crewId);
  return crewDay.length > 1 ? `Stop ${crewDay.indexOf(b) + 1} of ${crewDay.length}` : null;
}

function renderToday() {
  const mine = todaysBookings();
  const open = mine.filter((b) => b.status !== 'completed').length;
  $('#today-count').textContent = mine.length ? `(${open})` : '';
  $('#today-note').textContent = new Date().toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' })
    + (state.me.role === 'technician' && !state.myCrews.length ? ' · You are not on a crew yet, so nothing is booked to you.' : '');
  $('#today').replaceChildren(...(mine.length ? mine.map((b) => bookingCard(b, false, stopLabel(b, mine))) : [el('li', { class: 'muted' }, 'Nothing booked for today. Check Upcoming or Open jobs.')]));
  renderTodayStops(mine);
}

/** Today's stops in order (bookings are in time order, which is the route order once dispatch applies one). */
function todayStops(mine) {
  const live = mine.filter((b) => b.status !== 'cancelled');
  const next = live.find((b) => b.status !== 'completed');
  return live.map((b, i) => ({ booking: b, job: b.job, n: i + 1, next: b === next }));
}

const MAP_OPEN = 'jms.field.todayMap';
function renderTodayStops(mine) {
  const box = $('#today-map-box');
  const stops = todayStops(mine);
  box.hidden = !stops.length;
  if (!stops.length) return;
  const next = stops.find((s) => s.next);
  const nav = $('#next-stop');
  const href = next ? directionsUrl(next.job) : null;
  nav.hidden = !href;
  if (href) {
    nav.href = href;
    nav.textContent = `Navigate to next stop (${next.n}. ${next.job.number})`;
  }
  if (box.open) drawTodayMap(stops);
}

async function drawTodayMap(stops = todayStops(todaysBookings())) {
  const note = $('#today-map-note');
  try {
    const { pinned, unpinned } = await renderTodayMap($('#today-map'), stops, { onOpen: (id) => openJob(id) });
    note.textContent = !pinned ? 'None of today\'s stops has a location on the map yet.' : unpinned ? `${unpinned} stop${unpinned === 1 ? ' has' : 's have'} no location and ${unpinned === 1 ? 'is' : 'are'} not shown.` : '';
  } catch (err) {
    note.textContent = state.stale ? 'The map needs signal the first time it opens.' : err.message;
  }
}

function todaysBookings() {
  const start = dayStart(0).getTime();
  const end = dayStart(1).getTime();
  return state.bookings.filter((b) => new Date(b.windowStart).getTime() < end && new Date(b.windowEnd).getTime() > start);
}

function renderUpcoming() {
  const from = dayStart(1).getTime();
  const to = dayStart(8).getTime();
  const later = state.bookings.filter((b) => { const t = new Date(b.windowStart).getTime(); return t >= from && t < to; });
  const items = [];
  let lastDay = '';
  for (const b of later) {
    const day = new Date(b.windowStart).toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' });
    if (day !== lastDay) items.push(el('li', { class: 'day' }, day));
    lastDay = day;
    items.push(bookingCard(b));
  }
  $('#upcoming').replaceChildren(...(items.length ? items : [el('li', { class: 'muted' }, 'Nothing booked in the next 7 days.')]));
}

/** Open jobs for my departments or company that no crew of mine is booked on (decided by the server). */
const otherOpenJobs = () => state.openJobs;

function renderJobs() {
  const q = state.filter.toLowerCase();
  const all = otherOpenJobs();
  const shown = all.filter((j) => (!q || j.number.toLowerCase().includes(q) || j.title.toLowerCase().includes(q))
    && (!state.stageFilter || stageGroup(j) === state.stageFilter));
  $('#jobs').replaceChildren(...(shown.length ? shown.map((j) => card({ job: j, window: j.number, sub: null })) : [el('li', { class: 'muted' }, all.length ? 'No jobs match this filter.' : 'No other open jobs for your crew or company.')]));
  $('#jobs-count').textContent = shown.length === all.length ? `(${all.length})` : `(${shown.length} of ${all.length})`;
}

async function renderUsageList() {
  const status = $('#usage-filter').value;
  const [{ data }, rejected] = await Promise.all([
    offline.cachedGet(`/usage?status=${status}&order=newest&limit=200`),
    offline.cachedGet('/usage?status=rejected&submittedBy=me&limit=200'),
  ]);
  const n = rejected.data.items.length;
  $('#rejected-count').hidden = n === 0;
  $('#rejected-count').textContent = n;
  const recent = data.items;
  $('#usage-list').replaceChildren(...(recent.length
    ? recent.map((u) => el('li', {}, el('button', { type: 'button', onclick: () => openJob(u.jobId, { usageId: u.id }) },
      el('span', { class: 'top' }, el('span', {}, `${u.code} · ${u.quantity} ${u.unit}`), el('span', { class: `status-${u.status}` }, u.status)),
      el('span', { class: 'sub' }, `${u.jobNumber} · ${u.workDate}${u.worker ? ` · ${u.worker}` : ''}`),
      u.status === 'rejected' ? el('span', { class: 'sub status-rejected' }, `Reviewer: ${u.reviewNote}`) : null)))
    : [el('li', { class: 'muted' }, 'Nothing here.')]));
}

// ---------------------------------------------------------------------------
// Alerts
// ---------------------------------------------------------------------------

async function loadAlerts() {
  try {
    state.alerts = (await offline.cachedGet('/me/notifications?limit=30', 'alerts')).data;
  } catch {
    return; // alerts are a nicety: never block the page on them
  }
  renderAlerts();
}

function renderAlerts() {
  const { unread, items } = state.alerts;
  $('#bell-count').hidden = unread === 0;
  $('#bell-count').textContent = unread > 99 ? '99+' : unread;
  $('#bell').setAttribute('aria-label', unread ? `Alerts, ${unread} unread` : 'Alerts');
  const urgent = items.filter((n) => n.urgent && !n.readAt);
  const banner = $('#urgent-banner');
  banner.hidden = urgent.length === 0;
  banner.replaceChildren(...urgent.map((n) => el('div', { class: 'urgent-item' },
    el('span', {}, el('strong', {}, 'URGENT '), n.jobNumber ? `${n.jobNumber}: ` : '', n.message),
    el('button', { type: 'button', class: 'big', onclick: () => openAlert(n) }, n.jobId ? 'Open job' : 'Dismiss'))));
  $('#alerts-read-all').disabled = unread === 0;
  $('#alerts-list').replaceChildren(...(items.length ? items.map((n) => el('li', {}, el('button', {
    type: 'button', class: `alert${n.readAt ? '' : ' unread'}${n.urgent ? ' urgent' : ''}`, onclick: () => openAlert(n),
  },
  el('span', { class: 'top' }, el('span', {}, n.jobNumber ?? 'General'), el('span', { class: 'muted' }, fmtDateTime(n.createdAt))),
  el('span', {}, n.urgent ? `Urgent: ${n.message}` : n.message)))) : [el('li', { class: 'muted pad' }, 'No alerts.')]));
}

async function markRead(body) {
  try {
    await api('POST', '/me/notifications/read', body);
  } catch (err) {
    toast(describeError(err), 'err');
  }
  await loadAlerts();
}

async function openAlert(n) {
  setAlertsOpen(false);
  if (!n.readAt) await markRead({ ids: [n.id] });
  if (n.jobId) openJob(n.jobId);
}

function setAlertsOpen(open) {
  $('#alerts-panel').hidden = !open;
  $('#bell').setAttribute('aria-expanded', String(open));
}

// ---------------------------------------------------------------------------
// Job detail
// ---------------------------------------------------------------------------

function backButton() {
  return el('button', { type: 'button', class: 'small back', onclick: closeJob }, '← Back');
}

function setHash(jobId) {
  const next = jobId ? `#job=${encodeURIComponent(jobId)}` : location.pathname + location.search;
  history.replaceState(null, '', next);
}

function closeJob() {
  openSeq++;
  state.selectedJobId = null;
  setHash(null);
  $('.portal').classList.remove('has-job');
  $('#detail').replaceChildren(el('div', { class: 'empty muted' }, "Pick a job to see what's needed next."));
  renderAll();
}

/** True while the user has something half-typed or chosen in the open job (so a background refresh must not rebuild it). */
function detailDirty() {
  if (document.querySelector('dialog[open]')) return true;
  return [...$('#detail').querySelectorAll('input, select, textarea')].some((i) => (i.type === 'file' ? i.files.length : i.type !== 'checkbox' && i.type !== 'radio' && i.value !== '' && i.tagName !== 'SELECT'))
    || $('#detail').contains(document.activeElement) && ['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement.tagName) && !['checkbox', 'radio', 'file'].includes(document.activeElement.type);
}

/** opts.quiet: refresh in place (no Loading flash, keep scroll, keep old content on error). opts.usageId: scroll to and highlight that T&M entry. */
async function openJob(jobId, opts = {}) {
  const quiet = opts.quiet && jobId === state.selectedJobId;
  const seq = ++openSeq;
  state.selectedJobId = jobId;
  setHash(jobId);
  const portal = $('.portal');
  portal.classList.add('has-job');
  renderAll();
  const detail = $('#detail');
  const scroll = detail.scrollTop;
  if (!quiet) {
    detail.replaceChildren(backButton(), el('p', { class: 'muted' }, 'Loading…'));
    detail.scrollTop = 0;
    if (isMobile()) { detail.scrollIntoView({ block: 'start' }); window.scrollTo(0, 0); }
  }
  try {
    const [job, deps, asg, usage, atts, forms] = await Promise.all([
      offline.cachedGet(`/jobs/${jobId}?include=transitions,holds,tasks`, `job:${jobId}`).then((r) => r.data),
      offline.cachedGet(`/jobs/${jobId}/dependencies`, `job:${jobId}:deps`).then((r) => r.data),
      offline.cachedGet(`/jobs/${jobId}/assignments`, `job:${jobId}:asg`).then((r) => withQueuedStatus(r.data.items)),
      offline.cachedGet(`/jobs/${jobId}/usage`, `job:${jobId}:usage`).then((r) => r.data.items),
      offline.cachedGet(`/jobs/${jobId}/attachments`, `job:${jobId}:atts`).then((r) => r.data.items),
      offline.cachedGet(`/jobs/${jobId}/forms`, `job:${jobId}:forms`).then((r) => r.data.items),
    ]);
    const templates = (await offline.cachedGet(`/form-templates?jobType=${job.jobType}`, `templates:${job.jobType}`)).data.items;
    const jobType = await offline.cachedGet(`/job-types/${job.jobType}`, `jobtype:${job.jobType}`).then((r) => r.data).catch(() => null);
    const schema = jobType?.customFieldSchema;
    const queuedFiles = await offline.queuedUploads(jobId).catch(() => []);
    const history = await offline.cachedGet(`/jobs/${jobId}/history?limit=500`, `job:${jobId}:history`).then((r) => r.data.events).catch(() => []);
    if (seq !== openSeq) return;
    if (quiet && detailDirty()) return;
    const tasks = withQueuedTicks(job.tasks ?? []);
    const depts = myDepartments(state.me, state.myCrews);
    const booking = myBooking(asg, new Set(state.myCrews.map((c) => c.id)));
    const step = nextStep({ job, booking, tasks, depts, templates, forms, queued: offline.pendingFor(job.id), schema });
    releaseBlobs();
    // The notes thread draws its own heading.
    const thread = el('div', {});
    const notes = el('section', { class: 'card-block', id: 'notes-thread', 'aria-label': 'Notes' }, thread);
    detail.replaceChildren(...[
      backButton(),
      el('div', { class: 'job-head' },
        el('div', {},
          el('h2', {}, `${job.number} · ${job.title}`),
          el('p', { class: 'muted' }, [humanize(job.jobType), addressText(job)].filter(Boolean).join(' · ')),
        ),
        el('span', { class: 'stage-pill' }, job.stage.name),
        directionsLink(job, 'btn big'),
      ),
      slaHint(job),
      nowCard(step, (action) => runNow(job, action, schema)),
      siteContactBlock(job),
      notesBlock(job, schema, history),
      waitingBlock(job, queuedFiles),
      dependencyBlock(deps),
      checklistBlock(tasks, depts, { block, onChange: (t, done) => tickTask(job, t, done) }),
      stepsBlock(job, schema),
      missingEvidenceBlock(job, templates),
      photosBlock(job, atts, queuedFiles),
      formsBlock(job, forms, templates),
      notes,
      bookingsBlock(job, asg),
      usageBlock(job, usage),
    ].filter(Boolean));
    mountNotes(thread, job);
    if (quiet) detail.scrollTop = scroll;
    if (opts.usageId) {
      const row = detail.querySelector(`[data-usage-id="${opts.usageId}"]`);
      const entry = usage.find((u) => u.id === opts.usageId);
      if (row) {
        row.classList.add('hl');
        row.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }
      if (entry?.status === 'rejected') editUsage(job, entry);
    }
  } catch (err) {
    if (seq !== openSeq || quiet) return;
    detail.replaceChildren(backButton(), el('p', { class: 'error' }, describeError(err)));
  }
}

// Fields worth showing a tech up front: why the work came back, and how it should be done.
const BACK_NOTES = ['qa_rejection_reason', 'review_notes', 'qa_notes', 'rejection_reason'];

/** What the office wrote: the job notes, why it came back (if it did), the job's details, and its recent history. */
function notesBlock(job, schema, history) {
  const specs = schema ? fieldsFromSchema(schema) : [];
  const label = (k) => specs.find((f) => f.name === k)?.label ?? humanize(k);
  const show = (k, v) => {
    const f = specs.find((x) => x.name === k);
    if (typeof v === 'boolean') return v ? 'Yes' : 'No';
    if (f?.type === 'datetime') return fmtDateTime(v);
    if (f?.type === 'enum') return humanize(String(v));
    if (typeof v === 'object') return Array.isArray(v) ? `${v.length} item(s)` : '…';
    return String(v);
  };
  const cd = job.customData ?? {};
  const BACK_LABELS = { qa_rejection_reason: 'QA sent this back', review_notes: 'Review notes', qa_notes: 'QA notes', rejection_reason: 'Sent back' };
  const back = BACK_NOTES.filter((k) => cd[k]).map((k) => el('div', { class: 'blocker' }, el('strong', {}, `${BACK_LABELS[k] ?? label(k)}: `), String(cd[k])));
  const details = Object.entries(cd).filter(([k, v]) => !BACK_NOTES.includes(k) && v !== null && v !== '' && k !== 'cancel_reason');
  const recent = history.filter((e) => ['job.stage_changed', 'hold.added', 'hold.cleared', 'job.created'].includes(e.type)).slice(-5).reverse();
  const what = (e) => (e.type === 'job.stage_changed' ? `${humanize(e.data.transition)} → ${humanize(e.data.to)}`
    : e.type === 'hold.added' ? `On hold: ${humanize(e.data.hold?.type)}${e.data.hold?.reason ? ` (${e.data.hold.reason})` : ''}`
      : e.type === 'hold.cleared' ? `Hold lifted: ${humanize(e.data.hold?.type)}` : 'Job created');
  if (!job.description && !back.length && !details.length && !recent.length) return null;
  return block('About this job', null,
    ...back,
    job.description ? el('p', { class: 'job-notes' }, job.description) : null,
    details.length ? el('dl', { class: 'kv' }, ...details.flatMap(([k, v]) => [el('dt', {}, label(k)), el('dd', {}, show(k, v))])) : null,
    recent.length ? el('details', {}, el('summary', { class: 'muted small' }, 'Recent history'),
      el('ul', { class: 'history' }, recent.map((e) => el('li', {}, el('span', { class: 'muted small' }, `${fmtDateTime(e.time)} · ${e.data?.actor?.name ?? 'system'}: `), what(e))))) : null);
}

const PROBLEMS = [
  ['customer_unavailable', 'Customer not home / not available'],
  ['no_access', "Can't get access (gate, dog, locked)"],
  ['material_backorder', 'Missing material'],
  ['safety_issue', 'Unsafe to work'],
  ['weather', 'Weather'],
  ['needs_engineering', 'Needs engineering / different plan'],
  ['other', 'Something else'],
];

/** "Can't finish": put the job on hold with a reason dispatch can act on. Queues offline like everything else. */
async function reportProblem(job) {
  const values = await askFields(`${job.number}: can't finish`, [
    { name: 'type', label: "What's stopping you?", type: 'enum', options: PROBLEMS.map(([k]) => k), optionLabels: Object.fromEntries(PROBLEMS), required: true },
    { name: 'reason', label: 'Details for dispatch', type: 'textarea', required: true },
  ], { okLabel: 'Put on hold', intro: 'Dispatch sees this right away. You can lift the hold yourself once it is sorted.' });
  if (!values) return;
  const payload = { type: values.type, reason: values.reason };
  try {
    const how = await doOrQueue(job, () => api('POST', `/jobs/${job.id}/holds`, payload),
      { type: 'addHold', payload, label: `On hold: ${humanize(values.type)}` }, 'The hold');
    if (how === 'done') toast(`${job.number} is on hold: dispatch can see why`);
  } catch (err) {
    toast(describeError(err), 'err');
  }
  await Promise.all([loadLists(), openJob(job.id)]);
}

async function liftHold(job, h) {
  try {
    const how = await doOrQueue(job, () => api('POST', `/jobs/${job.id}/holds/clear`, { holdIds: [h.id] }),
      { type: 'clearHolds', payload: { holdIds: [h.id] }, label: `Hold lifted: ${humanize(h.type)}` }, 'Lifting the hold');
    if (how === 'done') toast('Hold lifted');
  } catch (err) {
    toast(describeError(err), 'err');
  }
  await Promise.all([loadLists(), openJob(job.id)]);
}

function block(title, action, ...content) {
  return el('section', { class: 'card-block' }, el('header', {}, el('h3', {}, title), action ?? null), ...content);
}

function dependencyBlock(deps) {
  const waiting = deps.dependsOn.filter((d) => !d.satisfied);
  const next = deps.blocking.filter((d) => d.category === 'open' || d.category === 'active');
  const parts = [];
  if (waiting.length) {
    parts.push(el('div', { class: 'blocker' }, `Can't start yet: waiting on ${waiting.map((d) => `${d.number} (${humanize(d.jobType)}, ${d.category === 'cancelled' ? 'cancelled' : 'in progress'})`).join(', ')}.`));
  } else if (deps.dependsOn.length) {
    parts.push(el('div', { class: 'ready' }, 'Everything this job depends on is done.'));
  }
  if (next.length) parts.push(el('p', { class: 'muted small' }, `Next in line once this is done: ${next.map((d) => `${d.number} (${humanize(d.jobType)})`).join(', ')}.`));
  return parts.length ? el('div', {}, parts) : null;
}


function stepsBlock(job, schema) {
  const holds = job.holds.filter((h) => h.open);
  const steps = myTransitions(job).map((t) => {
    const onlyInput = !!fieldsStepNeeds(t);
    const can = t.allowed || onlyInput;
    const queued = offline.pendingFor(job.id).some((c) => c.type === 'transition' && c.payload.transition === t.key);
    return el('div', { class: `transition${t.allowed ? ' allowed' : ''}` },
      el('strong', {}, t.name),
      queued ? el('button', { class: 'big', type: 'button', disabled: true }, 'Saved · waiting for signal')
        : can ? el('button', { class: 'primary big', type: 'button', onclick: () => runTransition(job, t, schema) }, onlyInput ? `${t.name}…` : t.name)
        : el('ul', { class: 'why' }, el('li', { class: 'muted' }, 'Not yet:'), t.failures.map((f) => el('li', {}, failureText(f, schema)))),
      onlyInput && !queued ? el('p', { class: 'muted small' }, t.failures.map((f) => failureText(f, schema)).join('; ')) : null,
    );
  });
  const closed = ['done', 'cancelled'].includes(job.stage.category);
  return block('Workflow steps', closed ? null : el('button', { type: 'button', class: 'small', onclick: () => reportProblem(job) }, "Can't finish…"),
    ...holds.map((h) => el('div', { class: 'blocker hold-row' },
      el('span', {}, `On hold: ${humanize(h.type)}${h.reason ? ` (${h.reason})` : ''}`),
      h.createdBy === state.me.clientId ? el('button', { type: 'button', class: 'small', onclick: () => liftHold(job, h) }, 'Lift hold') : null)),
    steps.length ? el('div', { class: 'steps' }, steps) : el('p', { class: 'muted' }, 'Nothing for you to do on this job right now.'));
}

/** Forms and photos the blocked next steps are still waiting for, read from the step failure messages. */
function missingEvidenceBlock(job, templates) {
  const rows = missingEvidence(job, templates).map((e) => {
    if (e.kind === 'form') {
      return el('div', { class: 'missing' }, el('span', {}, `📝 ${e.template?.name ?? humanize(e.key)} (for “${e.step.name}”)`),
        e.template ? el('button', { type: 'button', class: 'primary big', onclick: () => fillForm(job, e.template) }, `Fill “${e.template.name}”`) : el('span', { class: 'muted' }, 'No form available for this job type'));
    }
    const label = `${humanize(e.fileKind)}${e.tag ? ` tagged “${e.tag}”` : ''}`;
    return el('div', { class: 'missing' }, el('span', {}, `${e.fileKind === 'photo' ? '📷' : '📄'} ${e.message}${e.required ? '' : ` (${label})`} (for “${e.step.name}”)`),
      uploadButton(job, { kind: e.fileKind, tag: e.tag, label: e.fileKind === 'photo' ? 'Take photo' : `Add ${humanize(e.fileKind)}`, primary: true, camera: e.fileKind === 'photo' }));
  });
  if (!rows.length) return null;
  return block('Still missing', null, ...rows);
}

/** The site contact (name, phone, notes) when the job has one: tap to call. */
function siteContactBlock(job) {
  const c = job.siteContact && typeof job.siteContact === 'object' ? job.siteContact : null;
  if (!c || !(c.name || c.phone || c.notes)) return null;
  const tel = typeof c.phone === 'string' ? c.phone.replace(/[^\d+]/g, '') : '';
  return block('Site contact', null,
    el('div', { class: 'contact-row' },
      el('div', {}, el('strong', {}, c.name || 'Contact'), c.phone ? el('div', { class: 'muted small' }, c.phone) : null),
      tel ? el('a', { class: 'btn big primary', href: `tel:${tel}`, 'aria-label': `Call ${c.name || 'the site contact'} on ${c.phone}` }, 'Call') : null),
    c.notes ? el('p', { class: 'job-notes' }, c.notes) : null);
}

/**
 * The job's notes thread (shared/comments.js). Reads go through the phone's cache; a note written with no signal is
 * queued as an `addComment` sync command and sent later.
 */
function mountNotes(container, job) {
  try {
    mountComments(container, {
      jobId: job.id,
      me: state.me,
      fetchJson: async (path) => (await offline.cachedGet(path, `comments:${path}`)).data,
      send: (cmd) => sendCommand(job, cmd),
    });
  } catch (err) {
    container.replaceChildren(el('p', { class: 'muted' }, `Notes could not load: ${err.message}`));
  }
}

/** REST paths for commands the notes thread sends. Anything else goes through /sync/commands. */
const COMMAND_ROUTES = {
  addComment: (c) => ['POST', `/jobs/${c.jobId}/comments`, c.payload],
};

/**
 * Sends a command `{ type, jobId, payload, label? }` now, or queues it with no signal.
 * Resolves { status: 'sent', data } or { status: 'queued', id }; throws an API refusal.
 */
async function sendCommand(job, cmd) {
  const full = { jobId: job.id, ...cmd, id: cmd.id ?? crypto.randomUUID() };
  if (full.type === 'addComment') full.payload = { clientCommentId: full.id, ...full.payload };
  const route = COMMAND_ROUTES[full.type];
  try {
    if (route) {
      const [method, path, body] = route(full);
      return { status: 'sent', data: (await api(method, path, body, { 'idempotency-key': full.id })).data };
    }
    const { data } = await api('POST', '/sync/commands', { commands: [{ id: full.id, type: full.type, jobId: full.jobId, payload: full.payload }] });
    const r = data.results[0];
    if (r.status === 'rejected') throw Object.assign(new Error(r.error?.title ?? 'Refused'), { status: r.error?.status ?? 409, body: r.error });
    return { status: 'sent', data: r };
  } catch (err) {
    if (!offline.isNetworkError(err)) throw err;
    const queued = offline.enqueue({ ...full, jobNumber: job.number, label: full.label ?? (full.type === 'addComment' ? 'Note' : humanize(full.type)) });
    return { status: 'queued', id: queued.id };
  }
}

/** Does what the Now card offers. */
async function runNow(job, action, schema) {
  switch (action.type) {
    case 'booking': return setBookingStatus(action.booking, action.to, job.id);
    case 'form': return fillForm(job, action.template);
    case 'transition': return runTransition(job, action.t, schema);
    case 'file': return pickAndUpload(job, action.fileKind, action.tag ?? '', action.fileKind === 'photo');
    case 'checklist': {
      const list = $('#checklist');
      list?.scrollIntoView({ block: 'start', behavior: 'smooth' });
      list?.querySelector('input:not(:checked):not(:disabled)')?.focus({ preventScroll: true });
      return undefined;
    }
    default: return undefined;
  }
}

async function tickTask(job, task, done) {
  try {
    const how = await setTask(job, task, done);
    if (how === 'queued') toast('No signal. The tick is saved on this phone and will be sent automatically.', 'warn');
  } catch (err) {
    toast(err.status === 412 ? 'This task changed since you opened the job. Showing the latest.' : describeError(err), 'err');
  }
  await openJob(job.id, { quiet: true });
}

/** Changes on this phone that the server does not have yet. */
function waitingBlock(job, files) {
  const cmds = offline.pendingFor(job.id);
  if (!cmds.length && !files.length) return null;
  return block('Waiting for signal', null,
    el('p', { class: 'muted small' }, 'Saved on this phone. They are sent automatically when you have signal; the steps below update after that.'),
    el('ul', { class: 'waiting' },
      cmds.map((c) => el('li', {}, `⏳ ${c.label}`)),
      files.map((f) => el('li', {}, `⏳ ${f.kind === 'photo' ? 'Photo' : humanize(f.kind)} ${f.name}`))));
}

/** Online: do it now. No signal: queue it as a sync command and say so. Returns true when it was handled either way. */
async function doOrQueue(job, now, command, savedMsg) {
  try {
    await now();
    return 'done';
  } catch (err) {
    if (!offline.isNetworkError(err)) throw err;
    offline.enqueue({ jobId: job.id, jobNumber: job.number, ...command });
    toast(`No signal. ${savedMsg} is saved on this phone and will be sent automatically.`, 'warn');
    return 'queued';
  }
}

async function runTransition(job, t, schema) {
  let input;
  const needs = fieldsStepNeeds(t);
  if (needs?.length) {
    input = await askFields(t.name, stepFieldSpecs(needs, schema), { initial: job.customData, okLabel: t.name });
    if (!input) return;
  }
  try {
    const how = await doOrQueue(job, () => api('POST', `/jobs/${job.id}/transitions`, { transition: t.key, input }, { 'if-match': `"${job.version}"` }),
      { type: 'transition', payload: { transition: t.key, ...(input ? { input } : {}) }, label: t.name }, `“${t.name}”`);
    if (how === 'done') toast(`${job.number}: ${t.name}`);
  } catch (err) {
    toast(err.status === 412 ? 'This job changed since you opened it. Showing the latest.' : describeError(err), 'err');
  }
  await Promise.all([loadLists(), openJob(job.id)]);
}

/** Resolves true on OK, false on cancel. */
function confirmDialog(title, message, okLabel) {
  const dialog = $('#confirm-dialog');
  $('#confirm-title').textContent = title;
  $('#confirm-message').textContent = message;
  $('#confirm-ok').textContent = okLabel;
  return new Promise((resolve) => {
    dialog.onclose = () => resolve(dialog.returnValue === 'ok');
    dialog.returnValue = 'cancel';
    dialog.showModal();
  });
}

function bookingsBlock(job, asg) {
  const live = asg.filter((a) => a.status !== 'cancelled');
  const crewName = (id) => state.crews.find((c) => c.id === id)?.name ?? 'Crew';
  return block('Crew booking', null, live.length
    ? el('div', { class: 'bookings' }, live.map((a) => el('div', { class: 'booking-row' },
      el('div', {}, el('strong', {}, crewName(a.crewId)), el('div', { class: 'muted small' }, `${fmtDateTime(a.windowStart)} – ${fmtTime(a.windowEnd)} · ${humanize(a.status)}`)),
      FLOW[a.status] ? el('button', { class: 'primary big', type: 'button', onclick: () => setBookingStatus(a, FLOW[a.status].to, job.id) }, FLOW[a.status].label) : null)))
    : el('p', { class: 'muted' }, 'Not booked yet. Dispatch will book a crew.'));
}

async function setBookingStatus(a, status, jobId) {
  if (status === 'completed' && !await confirmDialog('Mark booking done?', 'This tells dispatch the crew has finished on site. It cannot be undone from here.', 'Mark done')) return;
  try {
    const job = state.jobs.find((j) => j.id === jobId) ?? { id: jobId, number: '' };
    const how = await doOrQueue(job, () => api('PATCH', `/assignments/${a.id}`, { status }, { 'if-match': `"${a.version}"` }),
      { type: 'updateAssignment', assignmentId: a.id, payload: { status }, label: `Booking: ${humanize(status)}` }, `“${humanize(status)}”`);
    if (how === 'done') toast(`Booking marked ${humanize(status)}`);
  } catch (err) {
    toast(err.status === 412 ? 'This booking changed. Showing the latest.' : describeError(err), 'err');
  }
  await Promise.all([loadLists(), state.selectedJobId === jobId ? openJob(jobId, { quiet: true }) : null]);
}

/** A big button that opens the camera (photos) or the file picker, then uploads what was chosen. */
function uploadButton(job, { kind, tag, label, primary = false, camera = false }) {
  const input = el('input', {
    type: 'file', class: 'sr-only', 'aria-label': label, multiple: !camera,
    accept: camera ? 'image/*' : IMAGE_OR_DOC, capture: camera ? 'environment' : null,
  });
  const btn = el('label', { class: `btn big${primary ? ' primary' : ''}` }, label, input);
  input.addEventListener('change', async () => {
    const files = [...input.files];
    if (!files.length) return;
    btn.classList.add('busy');
    for (const f of files) await uploadFile(job, f, kind, tag ?? '');
    input.value = '';
    btn.classList.remove('busy');
    await openJob(job.id);
  });
  return btn;
}

/** Opens the camera (or file picker) straight away from a tap, then uploads. Resolves when done or cancelled. */
function pickAndUpload(job, kind, tag, camera) {
  const input = el('input', { type: 'file', class: 'sr-only', 'aria-label': 'Choose a file', accept: camera ? 'image/*' : IMAGE_OR_DOC, capture: camera ? 'environment' : null, multiple: !camera });
  document.body.append(input);
  return new Promise((resolve) => {
    const done = () => { input.remove(); resolve(); };
    input.addEventListener('change', async () => {
      for (const f of [...input.files]) await uploadFile(job, f, kind, tag);
      done();
      await openJob(job.id, { quiet: true });
    });
    input.addEventListener('cancel', done);
    input.click();
  });
}

function photosBlock(job, atts, queuedFiles) {
  const items = photoItems(atts, queuedFiles, state.me);
  return block('Photos & files', items.length ? el('span', { class: 'muted small' }, `${items.length} photo${items.length === 1 ? '' : 's'}`) : null,
    photoGrid(job, items, { onChanged: () => openJob(job.id, { quiet: true }) }),
    fileList(atts),
    el('div', { class: 'upload-row' },
      uploadButton(job, { kind: 'photo', label: 'Take photo', camera: true, primary: true }),
      uploadButton(job, { kind: 'as_built', label: 'Add as-built' }),
      uploadButton(job, { kind: 'document', label: 'Add document' })));
}

/** Submitted forms (tap to read; correct from there), drafts kept on this phone, and every form to fill. */
function formsBlock(job, forms, templates) {
  const drafts = draftsFor(job.id);
  const tplOf = (key) => templates.find((t) => t.key === key) ?? null;
  const name = (key) => tplOf(key)?.name ?? humanize(key);
  return block('Forms', null,
    forms.length ? el('ul', { class: 'form-list' }, [...forms].reverse().map((f) => el('li', {},
      el('button', { type: 'button', class: 'form-item', onclick: () => openSubmission(job, f, tplOf(f.templateKey)) },
        el('span', {}, `📝 ${name(f.templateKey)}`),
        el('span', { class: 'muted small' }, `Submitted ${fmtDateTime(f.submittedAt)} · tap to read`))))) : el('p', { class: 'muted' }, 'No forms submitted yet.'),
    el('div', { class: 'upload-row' }, templates.map((t) => {
      const draft = drafts.find((d) => d.templateKey === t.key);
      return el('button', { type: 'button', class: 'big', onclick: () => fillForm(job, t) }, draft ? `Continue “${t.name}” (draft)` : `Fill “${t.name}”`);
    })));
}

async function openSubmission(job, submission, template) {
  const closed = ['done', 'cancelled'].includes(job.stage.category);
  if (await viewSubmission(template, submission, { canCorrect: !closed }) === 'correct') await fillForm(job, template, { initial: submission.data, correction: true });
}

/** Upload now; with no signal, keep the file on the phone and upload it when signal is back. */
async function uploadFile(job, original, kind, tag) {
  const file = await downscaleImage(original).catch(() => original);
  const location = kind === 'photo' ? await offline.currentPoint() : null;
  try {
    await offline.uploadNow(job.id, file, kind, tag, undefined, location);
    toast(`Uploaded ${file.name}`);
  } catch (err) {
    const retryLater = (offline.isNetworkError(err) && !err.status) || err.status === 408 || err.status === 429 || err.status >= 500;
    if (retryLater) {
      try {
        await offline.queueUpload(job.id, file, kind, tag, job.number, location);
        toast(err.status ? `${file.name} couldn't upload right now; it's saved on this phone and will retry.` : `No signal. ${file.name} is saved on this phone and will upload automatically.`, 'warn');
      } catch {
        toast(`${file.name}: no signal, and this phone cannot store it for later. Try again with signal.`, 'err');
      }
      return;
    }
    toast(`${file.name}: ${err.body ? describeError(err) : err.message}`, 'err');
  }
}
// ---------------------------------------------------------------------------
// Forms (rendered from the template's JSON Schema)
// ---------------------------------------------------------------------------

async function fillForm(job, template, { initial = {}, correction = false } = {}) {
  const key = draftKey(job.id, template.key);
  const { values: data } = await askWithDraft(correction ? `Correction: ${template.name}` : template.name, fieldsFromSchema(template.schema, template.ui), {
    key, initial, okLabel: correction ? 'Submit correction' : 'Submit form',
    intro: correction ? 'Starts from what was submitted. The first submission stays on record; this one is added after it.' : undefined,
  });
  if (!data) {
    await openJob(job.id, { quiet: true }); // shows "(draft)" on the form's button
    return;
  }
  const location = await offline.currentPoint();
  const payload = { templateKey: template.key, templateVersion: template.version, data, capturedAt: new Date().toISOString(), clientSubmissionId: crypto.randomUUID(), ...(location ? { location } : {}) };
  try {
    const how = await doOrQueue(job, () => api('POST', `/jobs/${job.id}/forms`, payload),
      { type: 'submitForm', payload, label: `Form: ${template.name}` }, `“${template.name}”`);
    clearDraft(key);
    if (how === 'done') toast(`${template.name} submitted`);
  } catch (err) {
    toast(`${describeError(err)}. Your answers are kept as a draft.`, 'err');
  }
  await openJob(job.id, { quiet: true });
}

// ---------------------------------------------------------------------------
// Time & materials
// ---------------------------------------------------------------------------

function usageBlock(job, usage) {
  const add = el('button', { type: 'button', class: 'small primary', onclick: () => editUsage(job) }, 'Add entry');
  return block('Time & materials', add, usage.length
    ? el('div', { class: 'table-wrap' }, el('table', { class: 'mini' },
      el('thead', {}, el('tr', {}, ['Date', 'Code', 'Qty', 'Worker', 'Status', ''].map((h) => el('th', {}, h)))),
      el('tbody', {}, usage.map((u) => el('tr', { 'data-usage-id': u.id },
        el('td', {}, u.workDate),
        el('td', { title: state.codes.find((c) => c.code === u.code)?.name ?? '' }, u.code),
        el('td', {}, `${u.quantity} ${u.unit}`),
        el('td', {}, u.worker ?? ''),
        el('td', { class: `status-${u.status}` }, u.status, u.status === 'rejected' ? el('div', { class: 'small' }, u.reviewNote) : null),
        el('td', {}, u.status === 'approved' || u.submittedBy !== state.me.clientId ? '' : el('button', { class: 'small', type: 'button', onclick: () => editUsage(job, u) }, u.status === 'rejected' ? 'Fix' : 'Edit')),
      )))))
    : el('p', { class: 'muted' }, 'No entries yet. Record labor, equipment, materials and footage as you go.'));
}

function editUsage(job, entry = null) {
  const dialog = $('#usage-dialog');
  const form = $('#usage-form');
  $('#usage-title').textContent = entry ? (entry.status === 'rejected' ? 'Fix and resubmit' : 'Edit entry') : 'Record time & materials';
  $('#usage-job').textContent = `${job.number} · ${job.title}${entry?.reviewNote ? ` · Reviewer: ${entry.reviewNote}` : ''}`;
  $('#usage-error').textContent = '';
  const byKind = Object.groupBy ? Object.groupBy(state.codes, (c) => c.kind) : state.codes.reduce((m, c) => ((m[c.kind] ??= []).push(c), m), {});
  form.code.replaceChildren(...Object.entries(byKind).map(([kind, codes]) => el('optgroup', { label: humanize(kind) },
    codes.map((c) => el('option', { value: c.code, selected: entry?.code === c.code }, `${c.code} – ${c.name}`)))));
  const syncUnit = () => { form.unit.value = state.codes.find((c) => c.code === form.code.value)?.unit ?? ''; };
  form.code.onchange = syncUnit;
  syncUnit();
  const crewChoices = state.myCrews.length ? state.myCrews : state.crews;
  form.crewId.replaceChildren(el('option', { value: '' }, '—'), ...crewChoices.map((c) => el('option', { value: c.id, selected: entry?.crewId === c.id }, c.name)));
  if (!entry && crewChoices.length === 1) form.crewId.value = crewChoices[0].id;
  form.quantity.value = entry?.quantity ?? '';
  form.workDate.value = entry?.workDate ?? today();
  form.workDate.max = today();
  form.worker.value = entry?.worker ?? '';
  form.notes.value = entry?.notes ?? '';
  form.onsubmit = async (e) => {
    if (e.submitter?.value !== 'ok') return;
    e.preventDefault();
    const body = {
      code: form.code.value, quantity: Number(form.quantity.value), workDate: form.workDate.value,
      crewId: form.crewId.value || null, worker: form.worker.value.trim() || null, notes: form.notes.value.trim() || null,
    };
    try {
      let how = 'done';
      if (entry) {
        how = await doOrQueue(job, () => api('PATCH', `/usage/${entry.id}`, body, { 'if-match': `"${entry.version}"` }),
          { type: 'updateUsage', usageId: entry.id, baseVersion: entry.version, payload: body, label: `T&M fix: ${body.code} × ${body.quantity}` }, 'This fix');
      } else {
        const payload = { ...body, clientEntryId: crypto.randomUUID() };
        how = await doOrQueue(job, () => api('POST', `/jobs/${job.id}/usage`, payload),
          { type: 'recordUsage', payload, label: `T&M: ${body.code} × ${body.quantity}` }, 'This entry');
      }
      dialog.close();
      if (how === 'done') toast(entry ? 'Entry resubmitted for review' : 'Entry recorded');
      await Promise.all([renderUsageList(), openJob(job.id)]);
    } catch (err) {
      $('#usage-error').textContent = describeError(err);
    }
  };
  dialog.showModal();
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

function switchTab(name) {
  for (const b of document.querySelectorAll('[role="tab"]')) b.setAttribute('aria-selected', String(b.dataset.tab === name));
  for (const p of document.querySelectorAll('[data-panel]')) p.hidden = p.dataset.panel !== name;
}
for (const b of document.querySelectorAll('[role="tab"]')) b.addEventListener('click', () => switchTab(b.dataset.tab));
$('#today-map-box').open = localStorage.getItem(MAP_OPEN) === '1';
$('#today-map-box').addEventListener('toggle', (e) => {
  localStorage.setItem(MAP_OPEN, e.target.open ? '1' : '0');
  if (e.target.open) drawTodayMap();
});
initViewer();

// The phone's status bar follows the app's theme.
const syncThemeColor = () => { $('meta[name="theme-color"]').content = getComputedStyle(document.documentElement).getPropertyValue('--panel').trim(); };
syncThemeColor();
new MutationObserver(syncThemeColor).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
$('#job-search').addEventListener('input', (e) => { state.filter = e.target.value.trim(); renderJobs(); });
$('#usage-filter').addEventListener('change', () => renderUsageList());
$('#stage-filter').addEventListener('change', (e) => { state.stageFilter = e.target.value; renderJobs(); });
$('#bell').addEventListener('click', () => setAlertsOpen($('#alerts-panel').hidden));
$('#alerts-read-all').addEventListener('click', () => markRead({ all: true }));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') setAlertsOpen(false); });
document.addEventListener('click', (e) => { if (!$('#alerts-panel').hidden && !e.target.closest('#alerts-panel, #bell')) setAlertsOpen(false); });

/** Reload the lists, alerts and (when nothing is half-typed) the open job. Quiet = background poll: skip when hidden, never toast. */
async function refresh({ quiet = false } = {}) {
  if (quiet && (document.hidden || $('#app').hidden || document.querySelector('dialog[open]'))) return;
  if ($('#app').hidden) return;
  const btn = $('#refresh');
  btn.disabled = true;
  try {
    await offline.flush();
    await Promise.all([loadLists(), loadAlerts()]);
    if (state.selectedJobId) {
      if (detailDirty()) { if (!quiet) toast('Lists refreshed. The open job was left alone because you have unsaved input.', 'warn'); }
      else await openJob(state.selectedJobId, { quiet: true });
    }
    if (!quiet) toast(state.stale ? 'No signal. Showing what this phone saved.' : 'Refreshed', state.stale ? 'warn' : '');
  } catch (err) {
    if (!quiet) toast(describeError(err), 'err');
  } finally {
    btn.disabled = false;
  }
}
$('#refresh').addEventListener('click', () => refresh());
setInterval(() => refresh({ quiet: true }), POLL_MS);
document.addEventListener('visibilitychange', () => { if (!document.hidden && Date.now() - state.updatedAt > POLL_MS) refresh({ quiet: true }); });

const hashJob = () => new URLSearchParams(location.hash.slice(1)).get('job');
window.addEventListener('hashchange', () => {
  const id = hashJob();
  if (id && id !== state.selectedJobId) openJob(id);
  else if (!id && state.selectedJobId) closeJob();
});

// ---------------------------------------------------------------------------
// Sync status: offline, waiting to send, refused by the server
// ---------------------------------------------------------------------------

function renderSync(st = offline.status()) {
  const pill = $('#sync-pill');
  pill.hidden = st.online && !st.pending;
  pill.className = `sync-pill${st.online ? '' : ' off'}`;
  pill.textContent = !st.online
    ? (st.pending ? `No signal · ${st.pending} waiting` : 'No signal')
    : `${st.pending} waiting to send`;
  pill.title = st.pending ? 'Saved on this phone. Sent automatically when there is signal. Tap to try now.' : 'Showing what this phone saved last.';
  const refused = offline.rejected();
  const box = $('#sync-rejected');
  box.hidden = !refused.length;
  box.replaceChildren(...(refused.length ? [
    el('div', { class: 'rej-head' },
      el('strong', {}, `${refused.length} change${refused.length === 1 ? ' was' : 's were'} not accepted`),
      el('button', { type: 'button', class: 'small', onclick: () => {
        if (!refused.some((r) => r.type === 'upload') || confirm('Dismiss all? Photos that were never uploaded are deleted from the phone.')) offline.dismissRejected();
      } }, 'Dismiss all')),
    el('ul', {}, refused.map((r) => el('li', {},
      el('button', { type: 'button', class: 'link', onclick: () => r.jobId && openJob(r.jobId) }, `${r.jobNumber ? `${r.jobNumber}: ` : ''}${r.label ?? humanize(r.type)}`),
      el('span', { class: 'muted small' }, ` — ${refusalText(r.error)}`),
      r.type === 'upload' ? el('button', { type: 'button', class: 'small', title: 'The photo is still on this phone', onclick: () => offline.retryUpload(r.id) }, 'Try again') : null,
      el('button', { type: 'button', class: 'small', 'aria-label': r.type === 'upload' ? 'Discard photo' : 'Dismiss', title: r.type === 'upload' ? 'Delete it from this phone' : 'Dismiss', onclick: () => {
        if (r.type !== 'upload' || confirm('Delete this photo from the phone? It was never uploaded.')) offline.dismissRejected(r.id);
      } }, '✕')))),
  ] : []));
}

/** Plain words for why the server refused something done offline. */
function refusalText(e = {}) {
  if (e.code === 'not_assigned') return "this job isn't booked to your crew (it was moved, or never booked to you); ask dispatch";
  if (e.code === 'guard_failed' || e.details?.failures) return `the job was not ready: ${(e.details?.failures ?? []).map((f) => f.message).join('; ') || e.title}`;
  if (e.code === 'invalid_status_change') return `the booking had already moved on (${e.title})`;
  if (e.status === 412) return 'someone changed it while you were offline; open the job to see the latest and try again';
  return e.title ?? 'refused by the server';
}

offline.onChange((st) => {
  renderSync(st);
  // Something was sent or refused: show the server's view again.
  if (st.lastSync !== state.lastSync) {
    state.lastSync = st.lastSync;
    if (!$('#app').hidden && state.me) refresh({ quiet: true });
  }
});
$('#sync-pill').addEventListener('click', async () => {
  const r = await offline.flush();
  if (r.applied) toast(`Sent ${r.applied} saved change${r.applied === 1 ? '' : 's'}`);
  else if (!offline.status().online) toast('Still no signal. Your changes stay saved on this phone.', 'warn');
});

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/portal/sw.js', { scope: '/portal/' }).catch(() => { /* the app still works online */ });

startApp({
  offlineMe: () => offline.cachedValue('me'),
  // Technicians and contractors work here; so can internal staff (to see what a tech sees). Anyone who can read jobs may sign in.
  allow: (me) => (me.scopes?.includes('jobs:read') ? null : 'This login cannot read jobs, so the field app has nothing to show.'),
  onReady: async (me) => {
    state.me = me;
    offline.remember('me', me);
    offline.pruneCache();
    pruneDrafts();
    renderSync();
    const field = me.role === 'contractor' || me.role === 'technician';
    // Links to internal tools are for office staff only.
    $('#apps').hidden = field;
    await offline.flush().catch(() => null);
    const [codes, orgs] = await Promise.all([
      offline.cachedGet('/usage-codes?active=true', 'codes').catch(() => ({ data: { items: [] } })),
      me.role === 'contractor' ? offline.cachedGet('/orgs', 'orgs').catch(() => ({ data: { items: [] } })) : { data: { items: [] } },
    ]);
    state.codes = codes.data.items;
    await loadLists().catch((err) => toast(describeError(err), 'err'));
    const who = $('#whoami');
    if (me.role === 'contractor') {
      const org = orgs.data.items.find((o) => o.id === me.orgId);
      who.textContent = org?.name ?? me.name;
    } else {
      const names = state.myCrews.map((c) => c.name).join(', ');
      who.textContent = names ? `${me.name} · ${names}` : me.name;
    }
    await loadAlerts();
    const linked = hashJob();
    if (linked) openJob(linked);
  },
});

// A silent sign-in renewal (or a sign-in in another tab) is a good moment to send anything queued.
window.addEventListener('jms:session', (e) => { if (e.detail?.signedIn) offline.flush().catch(() => null); });
