// Action targets: where workflow `send` and `notify` actions deliver (billing, the 811 center, a pager gateway).
// Lists them with the workflows that name each key, and warns about keys workflows use that nobody has set up.
import { $, api, describeError, el, toast } from '/shared/app.js';
import { openDialog, parseConfig, showSecret } from './dialogs.js';
import { sendTest } from './webhook-form.js';

const KEY = /^[a-z][a-z0-9_-]*$/;

/**
 * Where workflow definitions name targets: Map key → [{ workflow, name, version, where, action }].
 * `workflows` is [{ key, name, version, definition }] (published versions only).
 */
export function targetUsage(workflows) {
  const uses = new Map();
  const add = (key, use) => uses.set(key, [...(uses.get(key) ?? []), use]);
  for (const w of workflows) {
    const scan = (actions, where) => {
      for (const a of actions ?? []) {
        if ((a.type === 'send' || a.type === 'notify') && a.target) add(a.target, { workflow: w.key, name: w.name, version: w.version, where, action: a.type });
      }
    };
    scan(w.definition?.onCreate, 'when a job is created');
    for (const t of w.definition?.transitions ?? []) scan(t.actions, t.name ?? t.key);
  }
  return uses;
}

async function publishedWorkflows() {
  const list = (await api('GET', '/workflows')).data.items;
  const wanted = list.flatMap((w) => w.versions.filter((v) => v.status === 'published').map((v) => ({ key: w.key, name: w.name, version: v.version })));
  return Promise.all(wanted.map(async (w) => ({ ...w, definition: (await api('GET', `/workflows/${w.key}/versions/${w.version}`)).data.definition })));
}

const usesText = (uses) => {
  // "Drop Install v3: Close, Request locate · Fiber Cut v1: when a job is created"
  const byWf = new Map();
  for (const u of uses) {
    const k = `${u.name} v${u.version}`;
    byWf.set(k, [...new Set([...(byWf.get(k) ?? []), `${u.where} (${u.action})`])]);
  }
  return [...byWf].map(([wf, where]) => `${wf}: ${where.join(', ')}`);
};

export async function loadTargets({ canTest }) {
  const [targets, transforms, workflows] = await Promise.all([
    api('GET', '/action-targets').then((r) => r.data.items),
    api('GET', '/webhooks/transforms').then((r) => r.data.items).catch(() => []),
    publishedWorkflows(),
  ]);
  const usage = targetUsage(workflows);
  const known = new Set(targets.map((t) => t.key));
  const missing = [...usage.keys()].filter((k) => !known.has(k)).sort();
  const reload = () => loadTargets({ canTest }).catch((e) => toast(describeError(e), 'err'));
  const box = $('#targets');

  const warning = missing.length ? el('div', { class: 'warn-block', role: 'alert' },
    el('strong', {}, `${missing.length === 1 ? 'One target key is' : `${missing.length} target keys are`} used by workflows but not set up.`),
    el('p', { class: 'small' }, 'Until a target exists, those sends are recorded in the job\'s history and go nowhere.'),
    el('ul', {}, missing.map((k) => el('li', {},
      el('code', {}, k), ' — ', usesText(usage.get(k)).join(' · '), ' ',
      el('button', { type: 'button', class: 'small primary', onclick: () => editTarget({ key: k }, transforms).then((ok) => ok && reload()) }, `Set up ${k}`))))) : null;

  const rows = targets.map((t) => {
    const uses = usage.get(t.key) ?? [];
    const result = el('div', { class: 'small test-result' });
    return el('tr', {},
      el('td', {}, el('strong', {}, t.name), el('div', {}, el('code', {}, t.key)), !t.active ? el('span', { class: 'pill off' }, 'paused') : null),
      el('td', {}, el('code', { class: 'url' }, t.url), el('div', { class: 'muted small' }, t.transform ? (transforms.find((x) => x.key === t.transform)?.name ?? t.transform) : 'CloudEvents (no transform)'), result),
      el('td', { class: 'small' }, uses.length ? el('ul', { class: 'uses' }, usesText(uses).map((u) => el('li', {}, u))) : el('span', { class: 'muted' }, 'No published workflow names this key')),
      el('td', { class: 'row-actions' },
        el('button', { type: 'button', class: 'small', onclick: () => editTarget(t, transforms).then((ok) => ok && reload()) }, 'Edit'),
        el('button', {
          type: 'button', class: 'small',
          onclick: async () => {
            try {
              await api('PUT', `/action-targets/${t.key}`, { name: t.name, url: t.url, active: !t.active });
              toast(t.active ? `${t.name} paused: sends wait until it is resumed` : `${t.name} resumed`);
              reload();
            } catch (err) { toast(describeError(err), 'err'); }
          },
        }, t.active ? 'Pause' : 'Resume'),
        canTest ? el('button', {
          type: 'button', class: 'small',
          onclick: async (e) => {
            e.currentTarget.disabled = true;
            result.textContent = 'Sending a test event…';
            result.className = 'small test-result';
            try {
              const r = await sendTest(t.subscriptionId);
              result.textContent = r.text;
              result.className = `small test-result ${r.ok ? 'ok' : 'bad'}`;
            } catch (err) { result.textContent = describeError(err); result.className = 'small test-result bad'; }
            e.target.disabled = false;
          },
        }, 'Send test event') : null,
        el('button', {
          type: 'button', class: 'small danger',
          onclick: async () => {
            const warn = uses.length ? ` ${uses.length === 1 ? 'A published workflow names it' : `${uses.length} workflow steps name it`}, so those sends will go nowhere.` : '';
            if (!confirm(`Delete the target "${t.name}" (${t.key}) and its delivery history?${warn}`)) return;
            try {
              await api('DELETE', `/action-targets/${t.key}`);
              toast(`${t.name} deleted`);
              reload();
            } catch (err) { toast(describeError(err), 'err'); }
          },
        }, 'Delete')));
  });

  box.replaceChildren(
    el('div', { class: 'block-head' },
      el('p', { class: 'muted small' }, 'Workflows name a target by key in their Send and Notify steps; set up here where each key delivers. Deliveries are signed and retried like webhooks.'),
      el('button', { type: 'button', class: 'primary', onclick: () => editTarget(null, transforms).then((ok) => ok && reload()) }, '+ Add target')),
    ...(warning ? [warning] : []),
    targets.length
      ? el('table', { class: 'grid targets' },
        el('thead', {}, el('tr', {}, ['Target', 'Delivers to', 'Named by', ''].map((h) => el('th', {}, h)))),
        el('tbody', {}, rows))
      : el('p', { class: 'empty' }, 'No targets yet. Add one, or set up a key a workflow already uses.'),
  );
}

/** Add (t null), set up a missing key (t = { key }), or edit a target. Resolves true when saved. */
async function editTarget(t, transforms) {
  const existing = !!t?.url;
  const key = el('input', { name: 'key', required: true, pattern: '^[a-z][a-z0-9_\\-]*$', value: t?.key ?? '', readonly: !!t?.key, spellcheck: 'false', placeholder: 'billing' });
  const name = el('input', { name: 'name', required: true, value: t?.name ?? '', placeholder: 'e.g. Billing system' });
  const url = el('input', { name: 'url', type: 'url', required: true, value: t?.url ?? '', placeholder: 'https://billing.example.com/jms' });
  const desc = el('p', { class: 'muted small transform-desc' });
  const config = el('textarea', { name: 'transformConfig', rows: 4, spellcheck: 'false', placeholder: '{}' }, t?.transform ? JSON.stringify(t.transformConfig ?? {}, null, 2) : '');
  const configWrap = el('label', {}, 'Transform config (JSON)', config);
  const select = el('select', { name: 'transform' },
    el('option', { value: '' }, 'None: send the job.sent / job.notified event as a CloudEvent'),
    ...transforms.map((x) => el('option', { value: x.key, selected: x.key === t?.transform }, `${x.name} (${x.key})`)));
  const paint = () => {
    const x = transforms.find((y) => y.key === select.value);
    configWrap.hidden = !x;
    desc.textContent = x ? x.description : 'The receiver gets the workflow event itself.';
  };
  select.addEventListener('change', paint);
  paint();
  const out = await openDialog({
    title: existing ? `Edit ${t.name}` : t?.key ? `Set up ${t.key}` : 'Add an action target',
    wide: true,
    submitLabel: existing ? 'Save changes' : 'Add target',
    body: [
      el('div', { class: 'two' }, el('label', {}, 'Key (what workflows name)', key), el('label', {}, 'Name', name)),
      el('label', {}, 'URL', url),
      el('label', {}, 'Payload', select), desc, configWrap,
    ],
    onSubmit: async () => {
      const k = key.value.trim();
      if (!KEY.test(k)) throw new Error('Key: start with a letter; use only a–z, 0–9, - and _.');
      const body = { name: name.value.trim(), url: url.value.trim(), transform: select.value || null, transformConfig: select.value ? parseConfig(config.value, 'Transform config') : {} };
      if (!existing) {
        const current = (await api('GET', '/action-targets')).data.items;
        if (current.some((r) => r.key === k)) throw new Error(`Key: "${k}" is already set up. Edit it instead.`);
      }
      return (await api('PUT', `/action-targets/${k}`, body)).data;
    },
  });
  if (out?.secret) {
    await showSecret({
      title: `${out.target.name} is set up`,
      intro: `Workflows naming "${out.target.key}" now deliver here. The receiver verifies each delivery with this secret (Standard Webhooks).`,
      items: [{ label: 'Signing secret', value: out.secret, copyLabel: 'Copy secret' }],
    });
  }
  return !!out;
}
