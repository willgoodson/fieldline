// Inbound integrations: add or edit one, rotate its secret, switch it on or off.
import { api, el } from '/shared/app.js';
import { copyRow, openDialog, parseConfig, showSecret } from './dialogs.js';

const KEY = /^[a-z][a-z0-9_-]*$/;
/** First sentence of an adapter's description, for the one-line choice list. */
export const firstSentence = (s) => (String(s ?? '').match(/^.*?[.!?](\s|$)/)?.[0] ?? String(s ?? '')).trim();

/**
 * Add (no `integ`) or edit an integration. `adapters` is GET /integrations/adapters, `taken` the keys in use.
 * Resolves with the integration's key when saved, or null.
 */
export async function openIntegrationForm({ integ = null, adapters, taken = [] }) {
  const current = integ ? adapters.find((a) => a.key === integ.adapter) : null;
  const name = el('input', { name: 'name', required: true, value: integ?.name ?? '', placeholder: 'e.g. BSS production' });
  const key = el('input', { name: 'key', required: true, pattern: '^[a-z][a-z0-9_\\-]*$', value: integ?.key ?? '', readonly: !!integ, spellcheck: 'false', placeholder: 'bss' });
  const config = el('textarea', { name: 'config', rows: 8, spellcheck: 'false' }, JSON.stringify(integ?.config ?? current?.configDefaults ?? {}, null, 2));
  const messages = el('ul', { class: 'msg-types' });
  let configTouched = !!integ;
  config.addEventListener('input', () => { configTouched = true; });
  let keyTouched = !!integ;
  key.addEventListener('input', () => { keyTouched = true; });

  const chosen = () => (integ ? current : adapters.find((a) => a.key === adapterChoice.querySelector('input[name="adapter"]:checked')?.value));
  const paint = () => {
    const a = chosen();
    messages.replaceChildren(...(a?.messages ?? []).map((m) => el('li', {}, el('code', {}, m.type), ` — ${m.description}`)));
    if (a && !configTouched) config.value = JSON.stringify(a.configDefaults ?? {}, null, 2);
    if (a && !keyTouched && !taken.includes(a.key)) key.value = a.key;
  };
  const adapterChoice = integ
    ? el('div', { class: 'adapter-fixed' }, el('span', { class: 'muted small' }, 'Adapter'), el('div', {}, el('strong', {}, current?.name ?? integ.adapter), ` (${integ.adapter}). It can't change; add a new integration to use another adapter.`))
    : el('fieldset', { class: 'adapter-list' }, el('legend', {}, 'Adapter'),
      ...adapters.map((a, i) => el('label', { class: 'adapter-option' },
        el('input', { type: 'radio', name: 'adapter', value: a.key, required: true, checked: i === 0, onchange: paint }),
        el('span', {}, el('strong', {}, a.name), el('span', { class: 'muted small' }, ` ${firstSentence(a.description)}`)))));

  const pending = openDialog({
    title: integ ? `Edit ${integ.name}` : 'Add an inbound integration',
    intro: integ ? null : 'An external system posts signed messages to this integration. It acts through its own service client, so its changes are audited.',
    wide: true,
    submitLabel: integ ? 'Save changes' : 'Add integration',
    body: [
      adapterChoice,
      el('div', { class: 'two' }, el('label', {}, 'Name', name), el('label', {}, 'Key (part of the inbound URL)', key)),
      el('div', { class: 'small muted' }, 'Messages it understands:'), messages,
      el('label', {}, 'Adapter config (JSON)', config,
        el('span', { class: 'muted small' }, 'Starts from the adapter\'s defaults. Change the mapping here, for example which job type a BSS order type creates.')),
    ],
    onSubmit: async () => {
      const k = key.value.trim();
      if (!KEY.test(k)) throw new Error('Key: start with a letter; use only a–z, 0–9, - and _.');
      if (!integ && taken.includes(k)) throw new Error(`Key: "${k}" is already used by another integration.`);
      const a = chosen();
      const body = { adapter: a.key, name: name.value.trim(), config: parseConfig(config.value, 'Adapter config') };
      return (await api('PUT', `/integrations/${k}`, body)).data;
    },
  });
  paint();
  const out = await pending;
  if (out?.inboundSecret) {
    await showSecret({
      title: `${out.integration.name} is set up`,
      intro: 'Give the sending system the inbound URL and this secret. It signs every message with it (Standard Webhooks).',
      items: [
        { label: 'Inbound URL', value: location.origin + out.integration.inboundUrl, copyLabel: 'Copy inbound URL' },
        { label: 'Signing secret', value: out.inboundSecret, copyLabel: 'Copy secret' },
      ],
    });
  }
  return out?.integration.key ?? null;
}

/** Issues a new inbound secret after asking; the old one stops working at once. */
export async function rotateSecret(integ) {
  if (!confirm(`Issue a new signing secret for "${integ.name}"? The current secret stops working at once, so messages from the sender fail until it uses the new one.`)) return false;
  const { inboundSecret } = (await api('POST', `/integrations/${integ.key}/rotate-secret`)).data;
  await showSecret({
    title: `New secret for ${integ.name}`,
    items: [
      { label: 'Inbound URL', value: location.origin + integ.inboundUrl, copyLabel: 'Copy inbound URL' },
      { label: 'Signing secret', value: inboundSecret, copyLabel: 'Copy secret' },
    ],
  });
  return true;
}

/** Switches an integration on or off (off: its messages are refused and its service client is disabled). */
export async function setActive(integ, active) {
  if (!active && !confirm(`Deactivate "${integ.name}"? Its messages will be refused (401) until it is activated again.`)) return false;
  await api('PUT', `/integrations/${integ.key}`, { adapter: integ.adapter, name: integ.name, active });
  return true;
}

export { copyRow };
