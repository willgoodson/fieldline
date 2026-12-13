// Small dialog helpers for the Operations page: a form in a modal, and the "shown once" secret notice.
import { describeError, el, toast } from '/shared/app.js';

/**
 * Opens a modal form. `onSubmit(form)` may throw (its message is shown in the dialog) or return false to stay open.
 * Resolves with onSubmit's result, or null when cancelled.
 */
export function openDialog({ title, intro, body = [], submitLabel, wide = false, onSubmit }) {
  const error = el('p', { class: 'error', role: 'alert' });
  const submit = el('button', { value: 'ok', class: 'primary' }, submitLabel);
  const form = el('form', { method: 'dialog', class: 'ops-form' },
    el('h3', {}, title),
    intro ? el('p', { class: 'muted small' }, intro) : null,
    ...body,
    error,
    el('menu', { class: 'actions' }, el('button', { value: 'cancel', formnovalidate: true }, 'Cancel'), submit));
  const dialog = el('dialog', { class: `ops-dialog${wide ? ' wide' : ''}` }, form);
  document.body.append(dialog);
  return new Promise((resolve) => {
    let result = null;
    form.addEventListener('submit', async (e) => {
      if (e.submitter?.value !== 'ok') return;
      e.preventDefault();
      error.textContent = '';
      submit.disabled = true;
      try {
        const out = await onSubmit(form);
        if (out === false) return;
        result = out ?? true;
        dialog.close();
      } catch (err) {
        error.textContent = err.status ? describeError(err) : err.message;
      } finally {
        submit.disabled = false;
      }
    });
    dialog.addEventListener('close', () => { dialog.remove(); resolve(result); });
    dialog.showModal();
  });
}

async function copy(text, what) {
  try {
    await navigator.clipboard.writeText(text);
    toast(`${what} copied.`);
  } catch (err) {
    toast(`Could not copy: ${err.message}. Select the text and copy it instead.`, 'err');
  }
}

/** A value with a Copy button, e.g. an inbound URL. */
export function copyRow(label, value, copyLabel) {
  return el('div', { class: 'copy-row' },
    el('span', { class: 'muted small' }, label),
    el('code', { class: 'copy-value' }, value),
    el('button', { type: 'button', class: 'small', onclick: () => copy(value, label) }, copyLabel));
}

/**
 * The secret notice: shows each item once with a Copy button. The secret is never shown again,
 * so the dialog says so and only closes on purpose.
 */
export function showSecret({ title, intro, items }) {
  const dialog = el('dialog', { class: 'ops-dialog wide' },
    el('form', { method: 'dialog', class: 'ops-form' },
      el('h3', {}, title),
      el('p', { class: 'secret-warning' }, 'Copy the secret now. It is shown only this once; if it is lost, issue a new one.'),
      intro ? el('p', { class: 'muted small' }, intro) : null,
      ...items.map((i) => copyRow(i.label, i.value, i.copyLabel)),
      el('menu', { class: 'actions' }, el('button', { value: 'done', class: 'primary' }, 'I have saved it'))));
  dialog.addEventListener('cancel', (e) => e.preventDefault()); // Escape must not throw the secret away by accident
  document.body.append(dialog);
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => { dialog.remove(); resolve(); });
    dialog.showModal();
  });
}

/** Parses a JSON object typed into a config box; empty means {}. */
export function parseConfig(text, what = 'Config') {
  if (!text.trim()) return {};
  let v;
  try { v = JSON.parse(text); } catch (err) { throw new Error(`${what}: not valid JSON (${err.message})`); }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(`${what}: must be a JSON object, like {"key": "value"}`);
  return v;
}
