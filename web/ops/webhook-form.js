// Outbound webhook subscriptions: the add/edit form, and the test send.
import { api, el, humanize } from '/shared/app.js';
import { openDialog, parseConfig, showSecret } from './dialogs.js';

/** Event types the JMS emits, grouped by prefix (README "Event types"). */
export const EVENT_GROUPS = [
  ['job', ['job.created', 'job.updated', 'job.assigned', 'job.stage_changed', 'job.completed', 'job.cancelled', 'job.external_ref_linked',
    'job.external_ref_updated', 'job.dependency_added', 'job.dependency_removed', 'job.dependencies_met', 'job.workflow_migrated',
    'job.sla_breached', 'job.sent', 'job.notified']],
  ['task', ['task.created', 'task.updated', 'task.completed']],
  ['hold', ['hold.added', 'hold.cleared']],
  ['assignment', ['assignment.created', 'assignment.updated']],
  ['crew', ['crew.created', 'crew.updated']],
  ['form', ['form.submitted']],
  ['form_template', ['form_template.published']],
  ['attachment', ['attachment.added', 'attachment.deleted']],
  ['usage', ['usage.recorded', 'usage.updated', 'usage.approved', 'usage.rejected', 'usage.deleted']],
  ['workflow', ['workflow.published']],
];

/** Same rule the API applies to each entry. */
export const EVENT_PATTERN = /^(\*|[a-z_]+(\.[a-z_]+)*(\.\*)?)$/;

/** Splits typed event types ("job.*, task.completed") into a list; throws on one the API would refuse. */
export function parseEventTypes(text) {
  const list = [...new Set(text.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean))];
  const bad = list.filter((t) => !EVENT_PATTERN.test(t));
  if (bad.length) throw new Error(`Event types: "${bad.join('", "')}" ${bad.length === 1 ? 'is' : 'are'} not valid. Use an exact type (task.completed), a prefix ending in .* (job.*), or * for everything.`);
  return list;
}

/** Checkboxes for every known type and prefix, kept in step with a text box that also takes anything else. */
function eventPicker(initial) {
  const text = el('input', { name: 'eventTypes', required: true, spellcheck: 'false', autocomplete: 'off', placeholder: 'job.*, task.completed', value: initial.join(', ') });
  const boxes = [];
  const read = () => { try { return parseEventTypes(text.value); } catch { return text.value.split(/[\s,]+/).filter(Boolean); } };
  const sync = () => {
    const cur = new Set(read());
    for (const b of boxes) {
      b.checked = cur.has(b.value);
      // A type covered by a checked prefix (or by *) is implied: shown ticked and locked.
      const prefix = b.value.endsWith('.*') ? null : `${b.value.split('.')[0]}.*`;
      const implied = cur.has('*') && b.value !== '*' || (prefix && cur.has(prefix));
      b.disabled = !!implied;
      if (implied) b.checked = true;
    }
  };
  const toggle = (value, on) => {
    const cur = read().filter((t) => t !== value);
    if (on) cur.push(value);
    text.value = cur.join(', ');
    sync();
  };
  const box = (value, label) => {
    const b = el('input', { type: 'checkbox', value, onchange: (e) => toggle(value, e.target.checked) });
    boxes.push(b);
    return el('label', { class: 'inline check' }, b, label);
  };
  text.addEventListener('input', sync);
  const picker = el('details', { class: 'event-picker' },
    el('summary', {}, 'Pick from the list'),
    el('div', { class: 'event-all' }, box('*', 'Every event (*)')),
    el('div', { class: 'event-groups' }, ...EVENT_GROUPS.map(([g, types]) => el('fieldset', {},
      el('legend', {}, box(`${g}.*`, el('strong', {}, `All ${humanize(g)} events`))),
      ...types.map((t) => box(t, el('code', {}, t)))))));
  sync();
  return { node: el('div', { class: 'event-field' },
    el('label', {}, 'Event types', text,
      el('span', { class: 'muted small' }, 'Exact types or prefixes, separated by commas: job.* matches every job event, * matches everything.')),
    picker), text, sync };
}

function transformPicker(transforms, sub) {
  const desc = el('p', { class: 'muted small transform-desc' });
  const config = el('textarea', { name: 'transformConfig', rows: 4, spellcheck: 'false', placeholder: '{}' }, sub?.transform ? JSON.stringify(sub.transformConfig ?? {}, null, 2) : '');
  const configWrap = el('label', {}, 'Transform config (JSON)', config);
  const select = el('select', { name: 'transform' },
    el('option', { value: '' }, 'None: send each event as a CloudEvent'),
    ...transforms.map((t) => el('option', { value: t.key, selected: t.key === sub?.transform }, `${t.name} (${t.key})`)));
  const paint = () => {
    const t = transforms.find((x) => x.key === select.value);
    configWrap.hidden = !t;
    desc.textContent = t ? `${t.description} Acts on: ${t.eventTypes.join(', ')}. Other events are skipped, not sent.` : 'Receivers get the event as a CloudEvent (JSON), the same shape as GET /events.';
  };
  paint();
  return { node: el('div', {}, el('label', {}, 'Payload', select), desc, configWrap), select, config, paint };
}

/**
 * Add (no `sub`) or edit a subscription. Resolves true when saved.
 */
export async function openWebhookForm({ sub = null, transforms }) {
  const name = el('input', { name: 'name', required: true, value: sub?.name ?? '', placeholder: 'e.g. Billing system' });
  const url = el('input', { name: 'url', type: 'url', required: true, value: sub?.url ?? '', placeholder: 'https://receiver.example.com/hooks/jms' });
  const events = eventPicker(sub?.eventTypes ?? []);
  const tf = transformPicker(transforms, sub);
  tf.select.addEventListener('change', () => {
    tf.paint();
    // A transform names the events it acts on: start from those when nothing is picked yet.
    const t = transforms.find((x) => x.key === tf.select.value);
    if (t && !events.text.value.trim()) { events.text.value = t.eventTypes.join(', '); events.sync(); }
  });
  const created = await openDialog({
    title: sub ? `Edit ${sub.name}` : 'Add a webhook subscription',
    intro: sub ? null : 'The JMS will POST matching events to this URL, signed with a secret shown once after saving.',
    wide: true,
    submitLabel: sub ? 'Save changes' : 'Add subscription',
    body: [el('label', {}, 'Name', name), el('label', {}, 'URL', url), events.node, tf.node],
    onSubmit: async () => {
      const body = {
        name: name.value.trim(),
        url: url.value.trim(),
        eventTypes: parseEventTypes(events.text.value),
        transform: tf.select.value || null,
        transformConfig: tf.select.value ? parseConfig(tf.config.value, 'Transform config') : {},
      };
      if (!body.eventTypes.length) throw new Error('Event types: pick at least one.');
      if (sub) {
        await api('PATCH', `/webhooks/${sub.id}`, body);
        return true;
      }
      return (await api('POST', '/webhooks', body)).data;
    },
  });
  if (created?.secret) {
    await showSecret({
      title: `${created.name} is set up`,
      intro: 'The receiver verifies each delivery with this secret (Standard Webhooks: webhook-id, webhook-timestamp, webhook-signature headers).',
      items: [{ label: 'Signing secret', value: created.secret, copyLabel: 'Copy secret' }],
    });
  }
  return !!created;
}

/** Sends a test event and returns a short line describing what the receiver did. */
export async function sendTest(subId) {
  const r = (await api('POST', `/webhooks/${subId}/test`)).data;
  const took = `${r.latencyMs} ms`;
  if (r.ok) return { ok: true, text: `Test delivered: HTTP ${r.status} in ${took}.` };
  return { ok: false, text: r.status !== null ? `Test failed: the receiver answered HTTP ${r.status} after ${took}.` : `Test failed after ${took}: ${r.error}.` };
}
