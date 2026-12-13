// The job list: search, filters kept in the URL query, "Load more" paging and CSV export.
import { $, api, describeError, el, humanize, toast } from '/shared/app.js';
import { addressText, departmentName, fmtWindow, jobTypeName, priorityChip, ref, relTime, slaChip, slaInfo } from './util.js';

const PAGE = 50;
const EXPORT_MAX = 5000;
const DEFAULT_CATEGORY = 'open,active';
const FILTER_KEYS = ['q', 'sort', 'order', 'category', 'jobType', 'department', 'stage', 'priority', 'onHold', 'sla', 'within', 'booked', 'crewId', 'createdFrom', 'createdTo'];

const state = { items: [], cursor: null, loading: false, token: 0, scrollY: 0, loadedFor: null };

// ---------------------------------------------------------------------------
// URL ⇄ form ⇄ API query
// ---------------------------------------------------------------------------

/** The filters as they are in the URL (only non-default values are kept there). */
function urlFilters() {
  const p = new URLSearchParams(location.search);
  return Object.fromEntries(FILTER_KEYS.map((k) => [k, p.get(k) ?? '']));
}

function formToUrlParams() {
  const f = $('#filters');
  const p = new URLSearchParams();
  const set = (k, v) => { if (v !== '' && v != null) p.set(k, v); };
  set('q', f.q.value.trim());
  if (f.sort.value !== 'updated') set('sort', f.sort.value);
  set('order', f.order.value);
  const cats = [...f.querySelectorAll('input[name=category]:checked')].map((i) => i.value).join(',');
  if (cats !== DEFAULT_CATEGORY) set('category', cats || 'all');
  for (const k of ['jobType', 'department', 'stage', 'priority', 'onHold', 'sla', 'booked', 'crewId', 'createdFrom', 'createdTo']) set(k, f[k].value);
  if (f.sla.value === 'due' && f.within.value && f.within.value !== '24') set('within', f.within.value);
  return p;
}

function urlToForm() {
  const v = urlFilters();
  const f = $('#filters');
  f.q.value = v.q;
  f.sort.value = v.sort || 'updated';
  f.order.value = v.order;
  const cats = (v.category || DEFAULT_CATEGORY) === 'all' ? [] : (v.category || DEFAULT_CATEGORY).split(',');
  for (const i of f.querySelectorAll('input[name=category]')) i.checked = cats.includes(i.value);
  for (const k of ['jobType', 'department', 'stage', 'priority', 'onHold', 'sla', 'booked', 'crewId', 'createdFrom', 'createdTo']) {
    const ctl = f[k];
    if (ctl.tagName === 'SELECT' && v[k] && ![...ctl.options].some((o) => o.value === v[k])) ctl.append(el('option', { value: v[k] }, v[k]));
    ctl.value = v[k];
  }
  f.within.value = v.within || '24';
  $('#within-wrap').hidden = f.sla.value !== 'due';
  const extra = ['jobType', 'department', 'stage', 'priority', 'onHold', 'sla', 'booked', 'crewId', 'createdFrom', 'createdTo'].some((k) => v[k]);
  if (extra) showMore(true);
}

const localMidnightIso = (ymd, addDays = 0) => {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(y, m - 1, d + addDays).toISOString();
};

/** The API query for the current URL filters. */
function apiQuery(extra = {}) {
  const v = urlFilters();
  const q = new URLSearchParams();
  if (v.q) q.set('q', v.q);
  q.set('sort', v.sort || 'updated');
  if (v.order) q.set('order', v.order);
  const cat = v.category || DEFAULT_CATEGORY;
  if (cat !== 'all') q.set('category', cat);
  for (const k of ['jobType', 'department', 'stage', 'priority', 'onHold', 'crewId']) if (v[k]) q.set(k, v[k]);
  if (v.booked) q.set('hasAssignment', v.booked);
  if (v.sla === 'overdue') q.set('overdue', 'true');
  if (v.sla === 'due') q.set('slaDueBefore', new Date(Date.now() + Number(v.within || 24) * 3_600_000).toISOString());
  if (v.createdFrom) q.set('createdAfter', localMidnightIso(v.createdFrom));
  if (v.createdTo) q.set('createdBefore', localMidnightIso(v.createdTo, 1));
  q.set('include', 'nextBooking');
  for (const [k, val] of Object.entries(extra)) q.set(k, val);
  return q;
}

function navigate(push) {
  const p = formToUrlParams();
  const search = p.toString() ? `?${p}` : '';
  if (search === location.search) return;
  history[push ? 'pushState' : 'replaceState'](null, '', `${location.pathname}${search}`);
  load();
}

function showMore(open) {
  $('#more-filters').hidden = !open;
  $('#toggle-filters').setAttribute('aria-expanded', String(open));
  $('#toggle-filters').textContent = open ? 'Fewer filters' : 'More filters';
}

// ---------------------------------------------------------------------------
// Loading and rendering
// ---------------------------------------------------------------------------

export async function load({ more = false } = {}) {
  const token = ++state.token;
  state.loading = true;
  const status = $('#list-status');
  if (!more) {
    state.items = [];
    state.cursor = null;
    status.textContent = 'Loading…';
  }
  $('#load-more').disabled = true;
  try {
    const q = apiQuery({ limit: String(PAGE), ...(more && state.cursor ? { cursor: state.cursor } : {}) });
    const { data } = await api('GET', `/jobs?${q}`);
    if (token !== state.token) return;
    state.items.push(...data.items);
    state.cursor = data.nextCursor;
    state.loadedFor = location.search;
    await render(more ? data.items : null);
    status.textContent = state.items.length
      ? `Showing ${state.items.length} job${state.items.length === 1 ? '' : 's'}${state.cursor ? ' (more available)' : ''}.`
      : 'No jobs match these filters.';
  } catch (err) {
    if (token !== state.token) return;
    status.textContent = '';
    $('#jobs-rows').replaceChildren(el('tr', {}, el('td', { colspan: 10, class: 'error' }, describeError(err))));
  } finally {
    if (token === state.token) {
      state.loading = false;
      $('#load-more').disabled = false;
      $('#load-more').hidden = !state.cursor;
    }
  }
}

async function row(job) {
  const [typeName, deptName] = await Promise.all([jobTypeName(job.jobType), departmentName(job.stage.department)]);
  const nb = job.nextBooking;
  const open = () => { location.hash = `job=${encodeURIComponent(job.id)}`; };
  return el('tr', {
    class: `job-row${job.onHold ? ' held' : ''}`,
    onclick: (e) => { if (!e.target.closest('a')) open(); },
  },
  el('td', { 'data-label': 'Job', class: 'num' }, el('a', { href: `#job=${encodeURIComponent(job.id)}` }, job.number)),
  el('td', { 'data-label': 'Title', class: 'title' }, job.title),
  el('td', { 'data-label': 'Type' }, typeName),
  el('td', { 'data-label': 'Stage' }, job.stage.name, deptName ? el('span', { class: 'muted small block' }, deptName) : null),
  el('td', { 'data-label': 'Priority' }, priorityChip(job.priority)),
  el('td', { 'data-label': 'SLA' }, slaChip(job)),
  el('td', { 'data-label': 'Hold' }, job.onHold
    ? el('span', { class: 'chip hold', title: job.openHoldTypes.map(humanize).join(', ') }, `On hold${job.openHoldTypes.length ? `: ${humanize(job.openHoldTypes[0])}` : ''}${job.openHoldTypes.length > 1 ? ` +${job.openHoldTypes.length - 1}` : ''}`)
    : el('span', { class: 'muted-2' }, '—')),
  el('td', { 'data-label': 'Next booking' }, nb
    ? el('span', {}, nb.crewName, el('span', { class: 'muted small block' }, fmtWindow(nb.windowStart, nb.windowEnd)))
    : el('span', { class: 'muted-2' }, ['open', 'active'].includes(job.stage.category) ? 'Not booked' : '—')),
  el('td', { 'data-label': 'Address', class: 'addr' }, addressText(job.address) || el('span', { class: 'muted-2' }, '—')),
  el('td', { 'data-label': 'Updated', title: new Date(job.updatedAt).toLocaleString() }, relTime(job.updatedAt)));
}

async function render(appended) {
  const body = $('#jobs-rows');
  const rows = await Promise.all((appended ?? state.items).map(row));
  if (appended) body.append(...rows); else body.replaceChildren(...rows);
}

// ---------------------------------------------------------------------------
// CSV export
// ---------------------------------------------------------------------------

function csvCell(v) {
  let s = v == null ? '' : String(v);
  if (/^[=+@\t\r]/.test(s)) s = `'${s}`; // keep spreadsheets from running it as a formula
  return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

async function exportCsv() {
  const btn = $('#export-csv');
  const status = $('#list-status');
  btn.disabled = true;
  const items = [];
  try {
    let cursor = null;
    do {
      const q = apiQuery({ limit: '200', ...(cursor ? { cursor } : {}) });
      const { data } = await api('GET', `/jobs?${q}`);
      items.push(...data.items);
      cursor = data.nextCursor;
      status.textContent = `Exporting… ${items.length} jobs so far.`;
    } while (cursor && items.length < EXPORT_MAX);
    const rows = items.slice(0, EXPORT_MAX);
    const types = new Map((await ref.jobTypes()).map((t) => [t.key, t.name]));
    const head = ['Number', 'Title', 'Type', 'Stage', 'Department', 'Status', 'Priority', 'SLA due', 'Overdue', 'On hold', 'Hold types',
      'Next booking crew', 'Next booking start', 'Next booking end', 'Address', 'External refs', 'Created', 'Updated', 'Link'];
    const lines = [head, ...rows.map((j) => [
      j.number, j.title, types.get(j.jobType) ?? j.jobType, j.stage.name, j.stage.department ?? '', j.stage.category, j.priority,
      j.stage.slaDueAt ?? '', slaInfo(j)?.cls === 'overdue' ? 'yes' : 'no', j.onHold ? 'yes' : 'no', j.openHoldTypes.join(' '),
      j.nextBooking?.crewName ?? '', j.nextBooking?.windowStart ?? '', j.nextBooking?.windowEnd ?? '', addressText(j.address),
      j.externalRefs.map((r) => `${r.system}:${r.externalId}`).join(' '), j.createdAt, j.updatedAt,
      `${location.origin}/workorders/#job=${j.id}`,
    ])].map((r) => r.map(csvCell).join(','));
    const blob = new Blob([`﻿${lines.join('\r\n')}\r\n`], { type: 'text/csv;charset=utf-8' });
    const a = el('a', { href: URL.createObjectURL(blob), download: `jobs-${new Date().toISOString().slice(0, 10)}.csv` });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
    const capped = items.length > EXPORT_MAX || cursor;
    toast(`Exported ${rows.length} job${rows.length === 1 ? '' : 's'}${capped ? ` (the first ${EXPORT_MAX}; narrow the filters for the rest)` : ''}.`, capped ? 'warn' : '');
  } catch (err) {
    toast(`Export failed: ${describeError(err)}`, 'err');
  } finally {
    btn.disabled = false;
    status.textContent = state.items.length ? `Showing ${state.items.length} job${state.items.length === 1 ? '' : 's'}${state.cursor ? ' (more available)' : ''}.` : status.textContent;
  }
}

// ---------------------------------------------------------------------------
// Set-up
// ---------------------------------------------------------------------------

async function fillOptions() {
  const f = $('#filters');
  const [types, depts, crews, stages] = await Promise.all([ref.jobTypes(), ref.departments(), ref.crews(), ref.stages()]);
  const opts = (sel, items) => {
    const keep = sel.value;
    sel.replaceChildren(el('option', { value: '' }, 'Any'), ...items);
    if (keep && ![...sel.options].some((o) => o.value === keep)) sel.append(el('option', { value: keep }, keep));
    sel.value = keep;
  };
  opts(f.jobType, types.map((t) => el('option', { value: t.key }, `${t.name}${t.active ? '' : ' (switched off)'}`)));
  opts(f.department, depts.map((d) => el('option', { value: d.key }, d.name)));
  opts(f.crewId, crews.filter((c) => c.active !== false).map((c) => el('option', { value: c.id }, c.name)));
  // Stages grouped by workflow; one key can appear in several workflows, and the filter matches the key.
  const byWf = new Map();
  for (const s of stages) byWf.set(s.workflow, [...(byWf.get(s.workflow) ?? []), s]);
  const keep = f.stage.value;
  f.stage.replaceChildren(el('option', { value: '' }, 'Any'),
    ...[...byWf].map(([wf, ss]) => el('optgroup', { label: wf }, ss.map((s) => el('option', { value: s.key }, s.name)))));
  if (keep && ![...f.stage.options].some((o) => o.value === keep)) f.stage.append(el('option', { value: keep }, humanize(keep)));
  f.stage.value = keep;
}

export function showList() {
  $('#job-view').hidden = true;
  $('#list-view').hidden = false;
  document.title = 'Work orders · Field JMS';
  urlToForm();
  if (state.loadedFor !== location.search || !state.items.length) load();
  requestAnimationFrame(() => window.scrollTo(0, state.scrollY));
}

export function leaveList() {
  if (!$('#list-view').hidden) state.scrollY = window.scrollY;
}

let initialized = false;
export async function initList() {
  if (initialized) return;
  initialized = true;
  const f = $('#filters');
  urlToForm();
  fillOptions().then(urlToForm).catch(() => {});
  let timer;
  f.q.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => navigate(false), 300);
  });
  f.addEventListener('submit', (e) => { e.preventDefault(); clearTimeout(timer); navigate(true); });
  f.addEventListener('change', (e) => {
    if (e.target === f.q) return;
    if (e.target === f.sla) $('#within-wrap').hidden = f.sla.value !== 'due';
    navigate(true);
  });
  $('#toggle-filters').addEventListener('click', () => showMore($('#more-filters').hidden));
  $('#clear-filters').addEventListener('click', () => {
    history.pushState(null, '', location.pathname);
    urlToForm();
    load();
  });
  $('#load-more').addEventListener('click', () => load({ more: true }));
  $('#export-csv').addEventListener('click', exportCsv);
  window.addEventListener('popstate', () => {
    if (!$('#list-view').hidden) { urlToForm(); if (state.loadedFor !== location.search) load(); }
  });
}

