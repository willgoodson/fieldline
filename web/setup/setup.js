// Setup: the people, crews, departments and companies the rest of the system runs on.
import { $, api, describeError, el, fmtDateTime, humanize, startApp, toast } from '/shared/app.js';

const state = { me: null, people: [], crews: [], departments: [], orgs: [], scopes: [], canPeople: false };

const ROLES = {
  technician: { label: 'Field technician', help: 'Uses the field app: sees jobs booked to their crew, moves them along, logs time and materials.', scopes: ['jobs:read', 'jobs:write', 'jobs:transition'] },
  contractor: { label: 'Contractor', help: 'A contractor company\'s person: sees only jobs assigned to their company. Needs a contractor company.', scopes: ['jobs:read', 'jobs:write', 'jobs:transition'] },
  dispatcher: { label: 'Dispatcher', help: 'Plans and books crews on the dispatch board.', scopes: ['jobs:read', 'jobs:write', 'jobs:transition', 'events:read', 'reports:read'] },
  department_lead: { label: 'Department lead', help: 'Runs their department\'s work and books crews, like a dispatcher, scoped to their departments.', scopes: ['jobs:read', 'jobs:write', 'jobs:transition', 'events:read', 'reports:read'] },
  admin: { label: 'Admin', help: 'Sets up workflows, people and integrations.', scopes: null /* all */ },
  read_only: { label: 'Read only', help: 'Can look at jobs and reports, change nothing.', scopes: ['jobs:read', 'events:read', 'reports:read'] },
  service: { label: 'Service (integration)', help: 'Another system calling the API, e.g. billing or the 811 bridge.', scopes: ['jobs:read', 'jobs:write', 'jobs:transition', 'events:read'] },
};
const roleLabel = (r) => ROLES[r]?.label ?? humanize(r);
const deptName = (k) => state.departments.find((d) => d.key === k)?.name ?? k;
const orgName = (id) => state.orgs.find((o) => o.id === id)?.name ?? '—';
const keyFrom = (name, dash = false) => name.toLowerCase().replace(/[^a-z0-9]+/g, dash ? '-' : '_').replace(/^[-_]+|[-_]+$/g, '').replace(/^(\d)/, 'x$1').slice(0, 60);

async function guard(fn, okMsg) {
  try {
    const r = await fn();
    if (okMsg) toast(okMsg);
    return r ?? true;
  } catch (err) {
    toast(describeError(err), 'err');
    return null;
  }
}

async function load() {
  const [crews, depts, orgs, people, scopes] = await Promise.all([
    api('GET', '/crews'), api('GET', '/departments'), api('GET', '/orgs'),
    state.canPeople ? api('GET', '/clients') : Promise.resolve({ data: { items: [] } }),
    state.canPeople ? api('GET', '/scopes') : Promise.resolve({ data: { items: [] } }),
  ]);
  state.crews = crews.data.items;
  state.departments = depts.data.items;
  state.orgs = orgs.data.items;
  state.people = people.data.items;
  state.scopes = scopes.data.items;
  render();
}

function render() {
  renderPeople();
  renderCrews();
  renderDepartments();
  renderOrgs();
  $('#n-people').textContent = state.canPeople ? `(${state.people.filter((p) => p.active).length})` : '';
  $('#n-crews').textContent = `(${state.crews.filter((c) => c.active).length})`;
  $('#n-departments').textContent = `(${state.departments.length})`;
  $('#n-orgs').textContent = `(${state.orgs.length})`;
}

// ---------------------------------------------------------------------------
// People
// ---------------------------------------------------------------------------

const crewsOf = (id) => state.crews.filter((c) => c.members.some((m) => m.clientId === id));

function renderPeople() {
  $('#add-person').disabled = !state.canPeople;
  const note = $('#people-note');
  note.hidden = state.canPeople;
  note.textContent = 'Managing people needs the admin:clients permission, which this sign-in does not have.';
  const q = $('#people-search').value.trim().toLowerCase();
  const showOff = $('#show-inactive').checked;
  const rows = state.people
    .filter((p) => showOff || p.active)
    .filter((p) => !q || [p.name, roleLabel(p.role), orgName(p.orgId), ...p.departments.map(deptName), ...crewsOf(p.id).map((c) => c.name)].join(' ').toLowerCase().includes(q))
    .sort((a, b) => Number(b.active) - Number(a.active) || a.name.localeCompare(b.name));
  $('#people').replaceChildren(...(rows.length ? rows.map((p) => el('tr', { class: p.active ? '' : 'inactive' },
    el('td', {}, el('strong', {}, p.name), p.id === state.me.clientId ? el('span', { class: 'muted small' }, ' (you)') : null,
      p.active ? null : el('span', { class: 'tag off' }, 'deactivated'),
      el('div', { class: 'muted small' }, p.id)),
    el('td', {}, roleLabel(p.role)),
    el('td', {}, p.orgId ? orgName(p.orgId) : el('span', { class: 'muted' }, '—')),
    el('td', {}, ...(p.departments.length ? p.departments.map((d) => el('span', { class: 'tag' }, deptName(d))) : [el('span', { class: 'muted' }, '—')])),
    el('td', {}, ...(crewsOf(p.id).length ? crewsOf(p.id).map((c) => el('span', { class: `tag${c.members.find((m) => m.clientId === p.id)?.isLead ? ' lead' : ''}` }, c.name)) : [el('span', { class: 'muted' }, '—')])),
    el('td', { class: 'row-actions' },
      el('button', { class: 'small', onclick: () => editPerson(p) }, 'Edit'),
      p.role === 'service' ? null : el('button', { class: 'small', onclick: () => issueCode(p), disabled: !p.active, title: 'A one-time code to sign in on a phone or computer, no secret needed' }, 'Sign-in code…'),
      p.role === 'service' ? null : el('button', { class: 'small', onclick: () => showDevices(p), title: 'Where this person is signed in' }, 'Devices…'),
      el('button', { class: 'small', onclick: () => resetPersonSecret(p), disabled: !p.active, title: 'Issue a new secret; the old one stops working' }, 'Reset secret'),
      p.id === state.me.clientId ? null : el('button', { class: `small${p.active ? ' danger' : ''}`, onclick: () => setPersonActive(p, !p.active) }, p.active ? 'Deactivate' : 'Reactivate')),
  )) : [el('tr', {}, el('td', { colspan: 6, class: 'muted' }, state.canPeople ? 'Nobody matches.' : ''))]));
}

function showSecret(client, secret) {
  $('#secret-name').textContent = client.name;
  $('#secret-id').textContent = client.id;
  $('#secret-value').textContent = secret;
  $('#copy-secret').onclick = async () => {
    await navigator.clipboard?.writeText(`Client ID: ${client.id}\nSecret: ${secret}`).catch(() => {});
    toast('Copied');
  };
  $('#close-secret').onclick = () => {
    $('#secret-value').textContent = '';
    $('#secret-dialog').close();
  };
  $('#secret-dialog').showModal();
}

function editPerson(p = null) {
  const form = $('#person-form');
  form.reset();
  $('#person-error').textContent = '';
  $('#person-title').textContent = p ? `Edit ${p.name}` : 'Add person';
  form.name.value = p?.name ?? '';
  form.role.replaceChildren(...Object.entries(ROLES).map(([k, r]) => el('option', { value: k, selected: k === (p?.role ?? 'technician') }, r.label)));
  const internal = state.orgs.find((o) => o.kind === 'internal');
  form.orgId.replaceChildren(el('option', { value: '' }, '— none —'),
    ...state.orgs.map((o) => el('option', { value: o.id, selected: o.id === (p ? p.orgId : internal?.id) }, `${o.name}${o.kind === 'contractor' ? ' (contractor)' : ''}`)));
  $('#person-depts').replaceChildren(...state.departments.map((d) => el('label', {},
    el('input', { type: 'checkbox', value: d.key, checked: p?.departments.includes(d.key) ?? false }), d.name)));
  const renderScopes = (role, current) => {
    const preset = ROLES[role]?.scopes ?? state.scopes;
    const on = new Set(current ?? preset);
    $('#person-scopes').replaceChildren(...state.scopes.map((s) => el('label', { title: s },
      el('input', { type: 'checkbox', value: s, checked: on.has(s) }), s)));
  };
  renderScopes(p?.role ?? 'technician', p?.scopes);
  const onRole = () => {
    const r = ROLES[form.role.value];
    $('#role-help').textContent = r?.help ?? '';
    if (form.role.value === 'contractor' && !state.orgs.find((o) => o.id === form.orgId.value)?.kind?.startsWith('contractor')) {
      const c = state.orgs.find((o) => o.kind === 'contractor');
      if (c) form.orgId.value = c.id;
    }
  };
  form.role.onchange = () => { onRole(); renderScopes(form.role.value); };
  onRole();
  form.onsubmit = async (e) => {
    if (e.submitter?.value !== 'ok') return;
    e.preventDefault();
    const body = {
      name: form.name.value.trim(),
      role: form.role.value,
      orgId: form.orgId.value || null,
      departments: [...$('#person-depts').querySelectorAll('input:checked')].map((i) => i.value),
      scopes: [...$('#person-scopes').querySelectorAll('input:checked')].map((i) => i.value),
    };
    if (body.role === 'contractor' && state.orgs.find((o) => o.id === body.orgId)?.kind !== 'contractor') {
      $('#person-error').textContent = 'A contractor must belong to a contractor company. Add the company first under Companies.';
      return;
    }
    try {
      if (p) {
        await api('PATCH', `/clients/${p.id}`, body);
        $('#person-dialog').close();
        toast(`${body.name} saved`);
      } else {
        const { data } = await api('POST', '/clients', body);
        $('#person-dialog').close();
        showSecret(data.client, data.secret);
      }
      await load();
    } catch (err) {
      $('#person-error').textContent = describeError(err);
    }
  };
  $('#person-dialog').showModal();
}

async function issueCode(p) {
  const r = await guard(async () => (await api('POST', `/clients/${p.id}/sign-in-codes`)).data);
  if (!r) return;
  const link = new URL(r.link, location.origin).href;
  $('#code-name').textContent = p.name;
  $('#code-value').textContent = r.code;
  $('#code-link').textContent = link;
  $('#code-expires').textContent = fmtDateTime(r.expiresAt);
  const copy = (text) => async () => { await navigator.clipboard?.writeText(text).catch(() => {}); toast('Copied'); };
  $('#copy-code-link').onclick = copy(link);
  $('#copy-code').onclick = copy(r.code);
  $('#close-code').onclick = () => {
    $('#code-value').textContent = '';
    $('#code-link').textContent = '';
    $('#code-dialog').close();
  };
  $('#code-dialog').showModal();
}

const METHOD = { sign_in_code: 'sign-in code', client_credentials: 'client ID and secret', oidc: 'single sign-on' };

async function showDevices(p) {
  $('#devices-name').textContent = p.name;
  const render = async () => {
    const r = await guard(async () => (await api('GET', `/clients/${p.id}/sessions`)).data);
    if (!r) return;
    $('#devices-signout-all').disabled = !r.items.length;
    $('#devices').replaceChildren(...(r.items.length ? r.items.map((d) => el('tr', {},
      el('td', {}, el('strong', {}, d.deviceLabel ?? 'Unnamed device'), d.current ? el('span', { class: 'muted small' }, ' (this browser)') : null,
        el('div', { class: 'muted small' }, `with a ${METHOD[d.method] ?? humanize(d.method)}`)),
      el('td', {}, fmtDateTime(d.createdAt)),
      el('td', {}, fmtDateTime(d.lastUsedAt)),
      el('td', { class: 'row-actions' }, el('button', { class: 'small danger', onclick: async () => {
        if (!confirm(`Sign ${p.name} out of ${d.deviceLabel ?? 'this device'}? They'll need a new sign-in code or their secret to sign in there again.`)) return;
        if (await guard(() => api('DELETE', `/sessions/${d.id}`), 'Device signed out')) await render();
      } }, 'Sign out this device')),
    )) : [el('tr', {}, el('td', { colspan: 4, class: 'muted' }, 'Not signed in on any device with a lasting sign-in.'))]));
  };
  $('#devices-signout-all').onclick = async () => {
    if (!confirm(`Sign ${p.name} out on every device? Their secret still works; to stop that too, reset it or deactivate them.`)) return;
    const r = await guard(async () => (await api('DELETE', `/clients/${p.id}/sessions`)).data);
    if (r) { toast(`Signed out of ${r.revoked} device${r.revoked === 1 ? '' : 's'}`); await render(); }
  };
  $('#close-devices').onclick = () => $('#devices-dialog').close();
  $('#devices').replaceChildren(el('tr', {}, el('td', { colspan: 4, class: 'muted' }, 'Loading…')));
  $('#devices-dialog').showModal();
  await render();
}

async function resetPersonSecret(p) {
  if (!confirm(`Reset ${p.name}'s secret? Their current secret stops working now, and they're signed out on every device; they'll need the new secret or a sign-in code to sign in again.`)) return;
  const r = await guard(async () => (await api('POST', `/clients/${p.id}/secret`)).data);
  if (r) showSecret(r.client, r.secret);
}

async function setPersonActive(p, active) {
  const msg = active ? `Reactivate ${p.name}? They can sign in again with their current secret.` : `Deactivate ${p.name}? They can't sign in any more and are signed out on every device. Their history stays.`;
  if (!confirm(msg)) return;
  if (await guard(() => api('PATCH', `/clients/${p.id}`, { active }), `${p.name} ${active ? 'reactivated' : 'deactivated'}`)) await load();
}

// ---------------------------------------------------------------------------
// Crews
// ---------------------------------------------------------------------------

function renderCrews() {
  const crews = [...state.crews].sort((a, b) => Number(b.active) - Number(a.active) || a.name.localeCompare(b.name));
  if (!crews.length) {
    $('#crews').replaceChildren(el('p', { class: 'muted' }, 'No crews yet. Add one, then add people to it.'));
    return;
  }
  $('#crews').replaceChildren(...crews.map((c) => {
    const memberIds = new Set(c.members.map((m) => m.clientId));
    const candidates = state.people.filter((p) => p.active && !memberIds.has(p.id) && (p.orgId === c.orgId || !p.orgId))
      .sort((a, b) => a.name.localeCompare(b.name));
    const pick = el('select', {}, el('option', { value: '' }, candidates.length ? 'Add a person…' : 'No one else in this company'),
      ...candidates.map((p) => el('option', { value: p.id }, `${p.name} · ${roleLabel(p.role)}`)));
    return el('article', { class: `crew-card${c.active ? '' : ' inactive'}` },
      el('h3', {}, c.name, c.active ? null : el('span', { class: 'tag off' }, 'inactive')),
      el('div', { class: 'muted small' }, `${orgName(c.orgId)}${c.department ? ` · ${deptName(c.department)}` : ''} · ${c.key}`),
      el('ul', {}, ...(c.members.length ? c.members.map((m) => el('li', {},
        el('span', {}, m.name), m.isLead ? el('span', { class: 'tag lead' }, 'lead') : null,
        el('span', { class: 'spacer' }),
        el('button', { class: 'small', onclick: () => setMember(c, m.clientId, !m.isLead) }, m.isLead ? 'Remove as lead' : 'Make lead'),
        el('button', { class: 'small', onclick: () => removeMember(c, m) }, 'Remove from crew'),
      )) : [el('li', { class: 'muted small' }, 'Nobody on this crew yet: its jobs reach no one in the field app.')])),
      state.canPeople ? el('div', { class: 'add-member' }, pick,
        el('button', { class: 'small', onclick: () => pick.value && setMember(c, pick.value, false) }, 'Add to crew')) : null,
      el('footer', {},
        el('button', { class: 'small', onclick: () => editCrew(c) }, 'Edit'),
        el('button', { class: `small${c.active ? ' danger' : ''}`, onclick: () => setCrewActive(c, !c.active) }, c.active ? 'Deactivate' : 'Reactivate')),
    );
  }));
}

async function setMember(c, clientId, isLead) {
  if (await guard(() => api('PUT', `/crews/${c.id}/members/${clientId}`, { isLead }))) await load();
}
async function removeMember(c, m) {
  if (!confirm(`Take ${m.name} off ${c.name}? They stop seeing this crew's jobs.`)) return;
  if (await guard(() => api('DELETE', `/crews/${c.id}/members/${m.clientId}`), `${m.name} removed from ${c.name}`)) await load();
}
async function setCrewActive(c, active) {
  if (!active && !confirm(`Deactivate ${c.name}? It can't be booked any more. Bookings already made stay.`)) return;
  if (await guard(() => api('PATCH', `/crews/${c.id}`, { active }), `${c.name} ${active ? 'reactivated' : 'deactivated'}`)) await load();
}

function editCrew(c = null) {
  const form = $('#crew-form');
  form.reset();
  $('#crew-error').textContent = '';
  $('#crew-title').textContent = c ? `Edit ${c.name}` : 'Add crew';
  form.name.value = c?.name ?? '';
  form.key.value = c?.key ?? '';
  form.key.readOnly = !!c;
  form.orgId.replaceChildren(...state.orgs.map((o) => el('option', { value: o.id, selected: o.id === (c?.orgId ?? state.orgs.find((x) => x.kind === 'internal')?.id) }, o.name)));
  form.orgId.disabled = !!c; // the API keeps a crew in its company
  form.department.replaceChildren(el('option', { value: '' }, '— none —'),
    ...state.departments.map((d) => el('option', { value: d.key, selected: d.key === c?.department }, d.name)));
  let keyEdited = !!c;
  form.key.oninput = () => { keyEdited = true; };
  form.name.oninput = () => { if (!keyEdited) form.key.value = keyFrom(form.name.value, true); };
  form.onsubmit = async (e) => {
    if (e.submitter?.value !== 'ok') return;
    e.preventDefault();
    const department = form.department.value || null;
    try {
      if (c) await api('PATCH', `/crews/${c.id}`, { name: form.name.value.trim(), department });
      else await api('POST', '/crews', { key: form.key.value.trim(), name: form.name.value.trim(), orgId: form.orgId.value, department });
      $('#crew-dialog').close();
      toast(c ? 'Crew saved' : 'Crew added: now add people to it');
      await load();
    } catch (err) {
      $('#crew-error').textContent = describeError(err);
    }
  };
  $('#crew-dialog').showModal();
}

// ---------------------------------------------------------------------------
// Departments and companies
// ---------------------------------------------------------------------------

function renderDepartments() {
  $('#departments').replaceChildren(...state.departments.map((d) => el('tr', {},
    el('td', {}, el('strong', {}, d.name)),
    el('td', { class: 'muted' }, d.key),
    el('td', { class: 'num' }, String(state.people.filter((p) => p.active && p.departments.includes(d.key)).length)),
    el('td', { class: 'num' }, String(state.crews.filter((c) => c.active && c.department === d.key).length)),
    el('td', { class: 'row-actions' },
      el('button', { class: 'small', onclick: () => simpleDialog('department', d) }, 'Rename'),
      el('button', { class: 'small danger', onclick: () => remove(`/departments/${d.key}`, d.name) }, 'Delete')),
  )));
}

function renderOrgs() {
  $('#orgs').replaceChildren(...state.orgs.map((o) => el('tr', {},
    el('td', {}, el('strong', {}, o.name), el('div', { class: 'muted small' }, o.key)),
    el('td', {}, o.kind === 'internal' ? 'Your company' : 'Contractor'),
    el('td', { class: 'num' }, String(state.people.filter((p) => p.active && p.orgId === o.id).length)),
    el('td', { class: 'num' }, String(state.crews.filter((c) => c.active && c.orgId === o.id).length)),
    el('td', { class: 'row-actions' },
      el('button', { class: 'small', onclick: () => simpleDialog('org', o) }, 'Rename'),
      el('button', { class: 'small danger', onclick: () => remove(`/orgs/${o.id}`, o.name) }, 'Delete')),
  )));
}

async function remove(path, name) {
  if (!confirm(`Delete ${name}? This can't be undone.`)) return;
  if (await guard(() => api('DELETE', path), `${name} deleted`)) await load();
}

function simpleDialog(kind, item = null) {
  const form = $('#simple-form');
  form.reset();
  $('#simple-error').textContent = '';
  const isOrg = kind === 'org';
  $('#simple-title').textContent = `${item ? 'Rename' : 'Add'} ${isOrg ? 'company' : 'department'}`;
  $('#simple-key-label').hidden = !!item;
  $('#simple-kind-label').hidden = !!item || !isOrg;
  form.key.required = !item;
  form.key.pattern = isOrg ? '^[a-z][a-z0-9_\\-]*$' : '^[a-z][a-z0-9_]*$';
  form.name.value = item?.name ?? '';
  let keyEdited = false;
  form.key.oninput = () => { keyEdited = true; };
  form.name.oninput = () => { if (!item && !keyEdited) form.key.value = keyFrom(form.name.value, isOrg); };
  form.onsubmit = async (e) => {
    if (e.submitter?.value !== 'ok') return;
    e.preventDefault();
    const name = form.name.value.trim();
    try {
      if (item) await api('PATCH', isOrg ? `/orgs/${item.id}` : `/departments/${item.key}`, { name });
      else await api('POST', isOrg ? '/orgs' : '/departments', isOrg ? { key: form.key.value.trim(), name, kind: form.kind.value } : { key: form.key.value.trim(), name });
      $('#simple-dialog').close();
      toast(`${name} saved`);
      await load();
    } catch (err) {
      $('#simple-error').textContent = describeError(err);
    }
  };
  $('#simple-dialog').showModal();
}

// ---------------------------------------------------------------------------

function switchTab(name) {
  for (const b of document.querySelectorAll('[role="tab"]')) b.setAttribute('aria-selected', String(b.dataset.tab === name));
  for (const p of document.querySelectorAll('[data-panel]')) p.hidden = p.dataset.panel !== name;
  history.replaceState(null, '', `#${name}`);
}
for (const b of document.querySelectorAll('[role="tab"]')) b.addEventListener('click', () => switchTab(b.dataset.tab));
$('#people-search').addEventListener('input', renderPeople);
$('#show-inactive').addEventListener('change', renderPeople);
$('#add-person').addEventListener('click', () => editPerson());
$('#add-crew').addEventListener('click', () => editCrew());
$('#add-department').addEventListener('click', () => simpleDialog('department'));
$('#add-org').addEventListener('click', () => simpleDialog('org'));

startApp({
  allow: (me) => (me.scopes.includes('admin:config') ? null : 'Setup needs an admin sign-in (admin:config).'),
  onReady: async (me) => {
    state.me = me;
    state.canPeople = me.scopes.includes('admin:clients');
    await load();
    const tab = location.hash.slice(1);
    if (['people', 'crews', 'departments', 'orgs'].includes(tab)) switchTab(tab);
  },
});
