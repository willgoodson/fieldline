// Operations: SLA risk and performance, inbound integrations (set up, traffic, replay), outbound webhooks
// (set up, test, health) and action targets for workflow send/notify steps.
import { $, api, describeError, el, fmtDateTime, humanize, startApp, toast } from '/shared/app.js';
import { openWebhookForm, sendTest } from './webhook-form.js';
import { openIntegrationForm, rotateSecret, setActive } from './integration-form.js';
import { loadTargets } from './targets.js';

const state = { me: null, tab: 'sla', integrations: [], adapters: new Map(), selected: null, msgFilter: '', msgItems: [], msgCursor: null };
const can = (scope) => state.me?.scopes.includes(scope);

// ---------------------------------------------------------------------------
// Tabs
// ---------------------------------------------------------------------------

const TAB_SCOPE = { sla: 'reports:read', integrations: 'integrations:manage', outbound: 'webhooks:manage', targets: 'admin:config' };

function showTab(tab) {
  state.tab = tab;
  for (const b of document.querySelectorAll('[role="tab"]')) b.setAttribute('aria-selected', String(b.dataset.tab === tab));
  for (const p of document.querySelectorAll('[data-panel]')) p.hidden = p.dataset.panel !== tab;
  history.replaceState(null, '', `#${tab}`);
  return refresh();
}

async function refresh() {
  try {
    if (state.tab === 'sla') {
      await Promise.all([loadAtRisk(), loadSummary()]);
      $('#sla-updated').textContent = `Updated ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
    } else if (state.tab === 'integrations') await loadIntegrations();
    else if (state.tab === 'targets') await loadTargets({ canTest: can('webhooks:manage') });
    else await loadSubscriptions();
  } catch (err) {
    toast(describeError(err), 'err');
  }
}

// The SLA tab re-reads itself every 60 s, but only while the page is visible.
setInterval(() => {
  if (document.visibilityState === 'visible' && state.tab === 'sla' && state.me) refresh();
}, 60_000);

// ---------------------------------------------------------------------------
// SLA
// ---------------------------------------------------------------------------

export function dueBadge(item) {
  const m = item.minutesLeft;
  const span = (mins) => {
    const a = Math.abs(mins);
    return a < 60 ? `${a} min` : a < 48 * 60 ? `${Math.round(a / 6) / 10} h` : `${Math.round(a / 144) / 10} d`;
  };
  if (item.paused) return el('span', { class: 'due paused', title: `On hold: ${item.openHoldTypes.map(humanize).join(', ')}` }, `on hold · ${m < 0 ? `${span(m)} over` : `${span(m)} left`}`);
  if (m < 0) return el('span', { class: 'due overdue' }, `${span(m)} overdue`);
  return el('span', { class: `due ${m < 60 ? 'soon' : 'ok'}` }, `${span(m)} left`);
}

async function loadAtRisk() {
  const hours = $('#risk-hours').value;
  const { items } = (await api('GET', `/reports/sla/at-risk?withinHours=${hours}`)).data;
  const box = $('#at-risk');
  if (!items.length) return box.replaceChildren(el('p', { class: 'empty' }, `Nothing is due in the next ${hours} hours.`));
  box.replaceChildren(el('table', { class: 'grid' },
    el('thead', {}, el('tr', {}, ['Job', 'Stage', 'Department', 'Priority', 'Due', ''].map((h) => el('th', {}, h)))),
    el('tbody', {}, items.map((i) => el('tr', {},
      el('td', {}, el('a', { href: `/board/?job=${encodeURIComponent(i.jobId)}` }, el('strong', {}, i.number)), el('div', { class: 'muted small' }, i.title)),
      el('td', {}, humanize(i.stage), el('div', { class: 'muted small' }, `since ${fmtDateTime(i.inStageSince)}`)),
      el('td', {}, humanize(i.department ?? '—')),
      el('td', {}, humanize(i.priority)),
      el('td', {}, fmtDateTime(i.slaDueAt)),
      el('td', { class: 'num' }, dueBadge(i)),
    ))),
  ));
}

const hours = (h) => (h === null ? '—' : h < 1 ? `${Math.round(h * 60)} min` : `${h.toFixed(1)} h`);

async function loadSummary() {
  const days = Number($('#sla-days').value);
  const groupBy = $('#sla-group').value;
  const from = new Date(Date.now() - days * 86_400_000).toISOString();
  const { items } = (await api('GET', `/reports/sla?groupBy=${groupBy}&from=${encodeURIComponent(from)}`)).data;
  const box = $('#sla-summary');
  if (!items.length) return box.replaceChildren(el('p', { class: 'empty' }, 'No stage finished in this period.'));
  box.replaceChildren(el('table', { class: 'grid' },
    el('thead', {}, el('tr', {},
      el('th', {}, { department: 'Department', stage: 'Stage', jobType: 'Job type' }[groupBy]), el('th', { class: 'num' }, 'Stints'), el('th', { class: 'num' }, 'Breached'),
      el('th', { class: 'num' }, 'Breach rate'), el('th', { class: 'num' }, 'Median working time'), el('th', { class: 'num' }, '90th percentile'),
      el('th', { class: 'num' }, 'Avg on hold'))),
    el('tbody', {}, items.map((i) => el('tr', {},
      el('td', {}, humanize(i.key)),
      el('td', { class: 'num' }, i.stints),
      el('td', { class: 'num' }, i.withSla ? `${i.breached} of ${i.withSla}` : '—'),
      el('td', { class: 'num' }, i.breachRate === null ? el('span', { class: 'muted' }, 'no SLA')
        : el('span', { class: 'rate' }, el('span', { class: 'bar' }, el('span', { style: `width:${Math.round(i.breachRate * 100)}%` })), `${Math.round(i.breachRate * 100)}%`)),
      el('td', { class: 'num' }, hours(i.medianWorkingHours)),
      el('td', { class: 'num' }, hours(i.p90WorkingHours)),
      el('td', { class: 'num' }, hours(i.avgHoursOnHold)),
    ))),
  ));
}

// ---------------------------------------------------------------------------
// Inbound integrations
// ---------------------------------------------------------------------------

async function loadIntegrations() {
  const [list, adapters] = await Promise.all([api('GET', '/integrations'), state.adapters.size ? null : api('GET', '/integrations/adapters')]);
  if (adapters) for (const a of adapters.data.items) state.adapters.set(a.key, a);
  state.integrations = list.data.items;
  const ul = $('#integrations');
  if (!state.integrations.length) {
    ul.replaceChildren(el('li', { class: 'empty' }, 'No integrations yet. Add one to let a BSS, 811 center or GIS send work in.'));
    $('#integration-detail').replaceChildren(el('p', { class: 'muted pad' }, 'Nothing to show yet.'));
    return;
  }
  if (!state.integrations.some((i) => i.key === state.selected)) state.selected = state.integrations[0].key;
  ul.replaceChildren(...state.integrations.map((i) => el('li', {}, el('button', {
    'aria-current': String(i.key === state.selected),
    onclick: () => { state.selected = i.key; state.msgFilter = ''; loadIntegrations(); },
  },
    el('span', { class: 'name' }, i.name),
    el('span', { class: 'meta' }, `${i.key} · ${state.adapters.get(i.adapter)?.name ?? i.adapter}`),
    el('span', { class: 'meta' }, i.lastMessageAt ? `last message ${fmtDateTime(i.lastMessageAt)}` : 'no messages yet'),
    el('span', { class: 'counts' },
      !i.active && el('span', { class: 'pill off' }, 'inactive'),
      ...['processed', 'ignored', 'failed'].map((s) => el('span', { class: `pill ${i.last24h[s] ? s : ''}`, title: 'last 24 hours' }, `${i.last24h[s]} ${s}`))),
  ))));
  await loadIntegrationDetail();
}

const summarize = (m) => {
  if (m.status === 'failed') return m.error?.message ?? 'failed';
  const r = m.result ?? {};
  if (m.status === 'ignored') return r.reason ?? 'ignored';
  const parts = [humanize(r.action ?? 'processed')];
  if (r.number) parts.push(r.number);
  if (r.waitingOn) parts.push(`waiting on ${r.waitingOn.join(', ')}`);
  if (r.conflicts) parts.push(r.conflicts.join(', '));
  if (r.transition) parts.push(r.transition.to ? `→ ${humanize(r.transition.to)}` : `not moved: ${r.transition.notTaken}`);
  if (r.done?.length) parts.push(r.done.join(', '));
  return parts.join(' · ');
};

async function copyInbound(integ) {
  try {
    await navigator.clipboard.writeText(location.origin + integ.inboundUrl);
    toast('Inbound URL copied.');
  } catch (err) {
    toast(`Could not copy the URL: ${err.message}`, 'err');
  }
}

async function replayAllFailed(integ) {
  try {
    const { items, nextCursor } = (await api('GET', `/integrations/${integ.key}/messages?status=failed&limit=100`)).data;
    if (!items.length) return toast('No failed messages to replay.');
    const partial = nextCursor ? ' Only the first 100 failed messages are included; run again for the rest.' : '';
    if (!window.confirm(`Replay ${items.length} failed message${items.length === 1 ? '' : 's'} on "${integ.name}" one by one?${partial}`)) return;
    let processed = 0;
    let stillFailing = 0;
    let requestErrors = 0;
    for (const m of items) {
      try {
        const out = (await api('POST', `/integrations/${integ.key}/messages/${m.id}/replay`)).data;
        if (out.status === 'failed') stillFailing += 1;
        else processed += 1;
      } catch {
        requestErrors += 1;
      }
    }
    const problems = stillFailing + requestErrors;
    toast(`Replayed ${items.length}: ${processed} processed, ${stillFailing} still failing${requestErrors ? `, ${requestErrors} request errors` : ''}.`, problems ? 'err' : '');
    await loadIntegrations();
  } catch (err) {
    toast(describeError(err), 'err');
  }
}

async function loadIntegrationDetail({ more = false } = {}) {
  const integ = state.integrations.find((i) => i.key === state.selected);
  if (!integ) return;
  const adapter = state.adapters.get(integ.adapter);
  const params = new URLSearchParams({ limit: '100' });
  if (state.msgFilter) params.set('status', state.msgFilter);
  if (more && state.msgCursor) params.set('before', state.msgCursor);
  const page = (await api('GET', `/integrations/${integ.key}/messages?${params}`)).data;
  if (state.selected !== integ.key) return; // the user switched integrations while this loaded
  state.msgItems = more ? [...state.msgItems, ...page.items] : page.items;
  state.msgCursor = page.nextCursor ?? null;
  const items = state.msgItems;

  const filter = el('select', { onchange: (e) => { state.msgFilter = e.target.value; state.msgCursor = null; loadIntegrationDetail(); } },
    ...[['', 'All messages'], ['failed', 'Failed'], ['processed', 'Processed'], ['ignored', 'Ignored']]
      .map(([v, label]) => el('option', { value: v, selected: v === state.msgFilter }, label)));

  const rows = items.flatMap((m) => {
    const expand = el('tr', { class: 'msg-row', hidden: true }, el('td', { class: 'expand', colspan: 5 },
      el('div', { class: 'small muted' }, `Sender's message id ${m.messageId} · ${m.attempts} attempt${m.attempts === 1 ? '' : 's'} · last run ${fmtDateTime(m.processedAt)}`),
      m.error && el('pre', { class: 'json' }, JSON.stringify(m.error, null, 2)),
      m.result && el('pre', { class: 'json' }, JSON.stringify(m.result, null, 2)),
      el('pre', { class: 'json' }, JSON.stringify(m.payload, null, 2)),
    ));
    const replay = m.status === 'failed' && el('button', {
      onclick: async (e) => {
        e.stopPropagation();
        try {
          const out = (await api('POST', `/integrations/${integ.key}/messages/${m.id}/replay`)).data;
          toast(out.status === 'failed' ? `Still failing: ${out.error?.message}` : `Replayed: ${summarize(out)}`, out.status === 'failed' ? 'err' : '');
          await loadIntegrations();
        } catch (err) { toast(describeError(err), 'err'); }
      },
    }, 'Replay');
    const row = el('tr', { class: 'clickable', onclick: () => { expand.hidden = !expand.hidden; } },
      el('td', {}, fmtDateTime(m.receivedAt)),
      el('td', {}, el('code', {}, m.type ?? '—')),
      el('td', {}, el('span', { class: `pill ${m.status}` }, m.status)),
      el('td', { class: `outcome ${m.status}` }, summarize(m)),
      el('td', { class: 'num' }, replay),
    );
    return [row, expand];
  });

  const loadMore = el('button', {
    onclick: async (e) => {
      e.currentTarget.disabled = true;
      try { await loadIntegrationDetail({ more: true }); } catch (err) { toast(describeError(err), 'err'); }
    },
  }, 'Load more');

  const act = (fn) => async () => {
    try { if (await fn()) await loadIntegrations(); } catch (err) { toast(describeError(err), 'err'); }
  };
  $('#integration-detail').replaceChildren(
    el('div', { class: 'block-head' },
      el('h2', {}, integ.name, !integ.active ? el('span', { class: 'pill off' }, 'inactive') : null),
      el('span', { class: 'controls small' },
        el('button', { type: 'button', class: 'small', onclick: act(async () => !!(await openIntegrationForm({ integ, adapters: [...state.adapters.values()] }))) }, 'Edit'),
        el('button', { type: 'button', class: 'small', onclick: act(() => rotateSecret(integ)) }, 'Rotate secret'),
        el('button', {
          type: 'button', class: `small${integ.active ? ' danger' : ''}`,
          onclick: act(async () => { const ok = await setActive(integ, !integ.active); if (ok) toast(`${integ.name} ${integ.active ? 'deactivated' : 'activated'}`); return ok; }),
        }, integ.active ? 'Deactivate' : 'Activate'))),
    el('p', { class: 'muted small about' }, adapter?.description ?? ''),
    el('div', { class: 'small' }, 'Senders post signed messages to ', el('code', {}, location.origin + integ.inboundUrl), ' ',
      el('button', { class: 'small', onclick: () => copyInbound(integ) }, 'Copy inbound URL'), '. It understands:'),
    el('ul', { class: 'msg-types' }, (adapter?.messages ?? []).map((t) => el('li', {}, el('code', {}, t.type), ` — ${t.description}`))),
    el('div', { class: 'card-block' },
      el('div', { class: 'block-head' },
        el('h2', {}, 'Messages'),
        el('span', { class: 'controls small' },
          el('label', { class: 'inline' }, 'Show ', filter),
          el('button', { class: 'small', onclick: () => replayAllFailed(integ) }, 'Replay all failed'),
        ),
      ),
      items.length
        ? el('table', { class: 'grid' }, el('thead', {}, el('tr', {}, ['Received', 'Type', 'Status', 'Outcome', ''].map((h) => el('th', {}, h)))), el('tbody', {}, rows))
        : el('p', { class: 'empty' }, state.msgFilter ? `No ${state.msgFilter} messages.` : 'No messages yet.'),
      state.msgCursor && el('p', { class: 'load-more' }, loadMore),
    ),
  );
}

// ---------------------------------------------------------------------------
// Outbound webhooks
// ---------------------------------------------------------------------------

let transformsCache = null;

async function loadSubscriptions() {
  const [subs, transforms] = await Promise.all([api('GET', '/webhooks'), transformsCache ?? api('GET', '/webhooks/transforms')]);
  transformsCache = transforms;
  const tf = new Map(transforms.data.items.map((t) => [t.key, t]));
  const box = $('#subscriptions');
  const plain = subs.data.items.filter((s) => !s.targetKey);
  const targets = subs.data.items.filter((s) => s.targetKey);
  const cards = await Promise.all([...plain, ...targets].map((s) => subscriptionCard(s, tf)));
  box.replaceChildren(
    ...(plain.length ? cards.slice(0, plain.length) : [el('p', { class: 'empty' }, 'No subscriptions yet. Add one to push events to another system.')]),
    ...(targets.length ? [
      el('h2', { class: 'section-title' }, 'Action targets'),
      el('p', { class: 'muted small' }, can('admin:config')
        ? 'Delivery health for workflow send and notify targets. Set them up in the Action targets tab.'
        : 'Delivery health for workflow send and notify targets. An admin sets them up.'),
      ...cards.slice(plain.length)] : []),
  );
}

async function subscriptionCard(s, tf) {
  const [{ items }, { items: dead }] = await Promise.all([
    api('GET', `/webhooks/${s.id}/deliveries?limit=500`).then((r) => r.data),
    api('GET', `/webhooks/${s.id}/deliveries?status=dead&limit=50`).then((r) => r.data),
  ]);
  const counts = {};
  for (const d of items) counts[d.status] = (counts[d.status] ?? 0) + 1;
  const result = el('div', { class: 'small test-result' });
  const run = (fn) => async () => {
    try { if (await fn() !== false) await loadSubscriptions(); } catch (err) { toast(describeError(err), 'err'); }
  };
  const isTarget = !!s.targetKey;
  return el('div', { class: 'sub-card' },
    el('div', { class: 'row' },
      el('div', { class: 'sub-main' },
        el('strong', {}, s.name), isTarget ? el('span', { class: 'pill' }, `target ${s.targetKey}`) : null, !s.active ? el('span', { class: 'pill off' }, 'paused') : null,
        el('div', { class: 'small muted' }, el('code', { class: 'url' }, s.url)),
        el('div', { class: 'small' }, s.transform ? `${tf.get(s.transform)?.name ?? s.transform}` : 'CloudEvents',
          isTarget ? ' · workflow send/notify steps naming this key' : [' · events ', el('code', {}, s.eventTypes.join(', '))]),
      ),
      el('div', { class: 'counts' },
        ...['delivered', 'pending', 'skipped', 'dead'].filter((k) => counts[k]).map((k) => el('span', { class: `pill ${k}` }, `${counts[k]} ${k}`)),
        counts.dead ? el('button', {
          type: 'button', class: 'small',
          onclick: run(async () => {
            const r = (await api('POST', `/webhooks/${s.id}/redeliver`, { allDead: true })).data;
            toast(`${r.requeued} deliver${r.requeued === 1 ? 'y' : 'ies'} queued again`);
          }),
        }, 'Retry dead') : null,
      ),
    ),
    el('div', { class: 'sub-actions' },
      el('button', {
        type: 'button', class: 'small',
        onclick: async (e) => {
          const b = e.currentTarget;
          b.disabled = true;
          result.className = 'small test-result';
          result.textContent = 'Sending a test event…';
          try {
            const r = await sendTest(s.id);
            result.textContent = r.text;
            result.className = `small test-result ${r.ok ? 'ok' : 'bad'}`;
          } catch (err) {
            result.textContent = describeError(err);
            result.className = 'small test-result bad';
          }
          b.disabled = false;
        },
      }, 'Send test event'),
      isTarget ? null : [
        el('button', { type: 'button', class: 'small', onclick: run(async () => !!(await openWebhookForm({ sub: s, transforms: transformsCache.data.items }))) }, 'Edit'),
        el('button', {
          type: 'button', class: 'small',
          onclick: run(async () => {
            await api('PATCH', `/webhooks/${s.id}`, { active: !s.active });
            toast(s.active ? `${s.name} paused: events are not queued for it until it is resumed` : `${s.name} resumed`);
          }),
        }, s.active ? 'Pause' : 'Resume'),
        el('button', {
          type: 'button', class: 'small danger',
          onclick: run(async () => {
            if (!confirm(`Delete the subscription "${s.name}" and its delivery history? The receiver stops getting events at once.`)) return false;
            await api('DELETE', `/webhooks/${s.id}`);
            toast(`${s.name} deleted`);
          }),
        }, 'Delete'),
      ],
      result,
    ),
    dead.length ? el('div', { class: 'dead' },
      el('div', { class: 'small muted' }, `Dead deliveries: showing ${dead.length} of ${counts.dead ?? 0}`),
      el('ul', { class: 'dead-list' }, dead.map((d) => el('li', {},
        el('code', {}, d.eventType), ' · ',
        el('span', { class: 'outcome failed' }, d.lastError ?? (d.lastStatusCode ? `HTTP ${d.lastStatusCode}` : 'no response')),
        ` · ${d.attempts} attempt${d.attempts === 1 ? '' : 's'} · ${fmtDateTime(d.createdAt)}`,
      ))),
    ) : null,
    el('p', { class: 'small muted' }, !items.length ? 'No deliveries yet.' : items.length === 1 ? 'Last delivery shown.' : `Last ${items.length} deliveries shown.`),
  );
}

async function addSubscription() {
  try {
    transformsCache ??= await api('GET', '/webhooks/transforms');
    if (await openWebhookForm({ transforms: transformsCache.data.items })) await loadSubscriptions();
  } catch (err) { toast(describeError(err), 'err'); }
}

async function addIntegration() {
  try {
    if (!state.adapters.size) for (const a of (await api('GET', '/integrations/adapters')).data.items) state.adapters.set(a.key, a);
    const key = await openIntegrationForm({ adapters: [...state.adapters.values()], taken: state.integrations.map((i) => i.key) });
    if (key) {
      state.selected = key;
      state.msgFilter = '';
      await loadIntegrations();
    }
  } catch (err) { toast(describeError(err), 'err'); }
}

// ---------------------------------------------------------------------------

startApp({
  allow: (me) => (Object.values(TAB_SCOPE).some((s) => me.scopes.includes(s)) && me.role !== 'contractor'
    ? null : 'This page needs reports:read, integrations:manage, webhooks:manage or admin:config.'),
  onReady: async (me) => {
    state.me = me;
    const tabs = [...document.querySelectorAll('[role="tab"]')];
    for (const b of tabs) {
      b.hidden = !can(TAB_SCOPE[b.dataset.tab]);
      b.onclick = () => showTab(b.dataset.tab);
    }
    $('#risk-hours').onchange = () => loadAtRisk().catch((e) => toast(describeError(e), 'err'));
    $('#sla-days').onchange = $('#sla-group').onchange = () => loadSummary().catch((e) => toast(describeError(e), 'err'));
    $('#refresh').onclick = refresh;
    $('#add-subscription').onclick = addSubscription;
    $('#add-integration').onclick = addIntegration;
    const wanted = location.hash.slice(1);
    const first = tabs.find((b) => !b.hidden && b.dataset.tab === wanted) ?? tabs.find((b) => !b.hidden);
    await showTab(first.dataset.tab);
  },
});
