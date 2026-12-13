// The "Now" card: the single next thing to do on a job, worked out from the data (booking status, the workflow's
// transitions and why each is blocked, the job's tasks and the evidence still missing), never from the job type.
//
// Order: On my way → I'm on site → safety checklist → checklist → missing photos and forms → the workflow step
// (for example "Start install" or "Submit for QA") → Finish visit. Right after "I'm on site" the job's start step
// comes up on its own when it is allowed, because nothing before it is missing.
import { el, humanize } from '/shared/app.js';
import { failureText, fieldsStepNeeds } from '/shared/fields.js';
import { openMine } from './checklist.js';

/** The booking statuses a crew moves through. */
export const BOOKING_FLOW = {
  scheduled: { to: 'en_route', label: 'On my way' },
  en_route: { to: 'on_site', label: "I'm on site" },
  on_site: { to: 'completed', label: 'Finish visit' },
};

// Steps this login can never take (wrong role or org) are someone else's job.
const NOT_MINE = ['scope', 'role', 'org', 'department'];
export const myTransitions = (job) => (job.transitions ?? []).filter((t) => !t.failures.some((f) => NOT_MINE.includes(f.guard)));

const EVIDENCE = ['formSubmitted', 'attachments'];
// A safety form is recognised by its template key or name, so any workflow's safety checklist is put first.
export const isSafetyTemplate = (tpl, key) => /safety/i.test(`${key ?? ''} ${tpl?.key ?? ''} ${tpl?.name ?? ''}`);

/**
 * Evidence the blocked steps still wait for, de-duplicated: forms ({ kind: 'form', key, template, safety, step })
 * and files ({ kind: 'file', fileKind, tag, required, have, message, step }).
 */
export function missingEvidence(job, templates) {
  const seen = new Set();
  const out = [];
  for (const t of myTransitions(job).filter((x) => !x.allowed)) {
    for (const f of t.failures) {
      if (f.guard === 'formSubmitted') {
        const key = f.details?.form;
        if (seen.has(`form:${key}`)) continue;
        seen.add(`form:${key}`);
        const template = templates.find((x) => x.key === key) ?? null;
        out.push({ kind: 'form', key, template, safety: isSafetyTemplate(template, key), step: t });
      } else if (f.guard === 'attachments') {
        const { kind = 'photo', tag, required, have } = f.details ?? {};
        const k = `att:${kind}:${tag ?? ''}`;
        if (seen.has(k)) continue;
        seen.add(k);
        out.push({ kind: 'file', fileKind: kind, tag, required, have, message: f.message, step: t });
      }
    }
  }
  return out;
}

/** My live booking on this job: the one my crew is working or will work next. */
export function myBooking(asg, myCrewIds) {
  const live = asg.filter((a) => myCrewIds.has(a.crewId) && !['cancelled', 'completed'].includes(a.status));
  const rank = { on_site: 0, en_route: 1, scheduled: 2 };
  return live.sort((a, b) => (rank[a.status] - rank[b.status]) || (Date.parse(a.windowStart) - Date.parse(b.windowStart)))[0] ?? null;
}

/**
 * What to do next. Returns { action, label, hint, phases }. `action` is one of
 *   { type: 'booking', booking, to }        { type: 'form', template }      { type: 'checklist' }
 *   { type: 'file', fileKind, tag }          { type: 'transition', t }       { type: 'none' }
 */
export function nextStep({ job, booking, tasks, depts, templates, forms, queued = [], schema }) {
  const closed = ['done', 'cancelled'].includes(job.stage?.category);
  const steps = closed ? [] : myTransitions(job).filter((t) => !/cancel/i.test(`${t.key} ${t.to}`));
  const evidence = closed ? [] : missingEvidence(job, templates);
  const safety = evidence.filter((e) => e.kind === 'form' && e.safety);
  const other = evidence.filter((e) => !(e.kind === 'form' && e.safety));
  const open = openMine(tasks, depts);
  const mineTotal = tasks.filter((t) => depts.has(t.department) && ['open', 'in_progress', 'done'].includes(t.status)).length;
  const runnable = steps.find((t) => t.allowed) ?? steps.find((t) => fieldsStepNeeds(t));
  const queuedStep = queued.find((c) => c.type === 'transition');
  const safetyDone = forms.some((f) => isSafetyTemplate(templates.find((x) => x.key === f.templateKey), f.templateKey));

  // The strip of phases under the button: what is done, what is now, what is left.
  const atSite = ['on_site', 'completed'].includes(booking?.status);
  const phases = [];
  if (booking) {
    phases.push({ label: 'On my way', done: booking.status !== 'scheduled' });
    phases.push({ label: 'On site', done: atSite });
  }
  if (safety.length || safetyDone) phases.push({ label: 'Safety', done: !safety.length });
  if (mineTotal) phases.push({ label: `Checklist ${mineTotal - open.length}/${mineTotal}`, done: !open.length });
  if (other.length) phases.push({ label: 'Photos & forms', done: false });
  const nextName = (runnable ?? steps[0])?.name;
  if (nextName) phases.push({ label: nextName, done: false });
  if (booking) phases.push({ label: 'Finish visit', done: false });

  const out = (action, label, hint, now) => {
    const i = phases.findIndex((p) => !p.done && (now === undefined || p.label.startsWith(now)));
    return { action, label, hint, phases: phases.map((p, j) => ({ ...p, now: j === i })) };
  };

  if (queuedStep) return out({ type: 'none' }, `${queuedStep.label} is saved`, 'It is sent automatically when you have signal; the next step shows after that.');
  if (booking?.status === 'scheduled') return out({ type: 'booking', booking, to: 'en_route' }, 'On my way', 'Tells dispatch you are heading to this job.', 'On my way');
  if (booking?.status === 'en_route') return out({ type: 'booking', booking, to: 'on_site' }, "I'm on site", 'Tap when you arrive.', 'On site');
  if (closed) {
    return booking ? out({ type: 'booking', booking, to: 'completed' }, 'Finish visit', `This job is ${humanize(job.stage.category === 'done' ? 'closed' : 'cancelled')}. Finish your visit.`, 'Finish visit')
      : out({ type: 'none' }, 'Nothing to do', `This job is ${job.stage.category === 'done' ? 'closed' : 'cancelled'}.`);
  }
  if (safety.length) {
    const s = safety[0];
    return s.template ? out({ type: 'form', template: s.template }, `Fill “${s.template.name}”`, `Needed before “${s.step.name}”.`, 'Safety')
      : out({ type: 'none' }, humanize(s.key), 'This form is not available for this job type; ask dispatch.');
  }
  if (open.length) return out({ type: 'checklist' }, `Checklist: ${open.length} left`, open.slice(0, 3).map((t) => t.title).join(' · '), 'Checklist');
  if (other.length) {
    const e = other[0];
    if (e.kind === 'form') {
      return e.template ? out({ type: 'form', template: e.template }, `Fill “${e.template.name}”`, `Needed before “${e.step.name}”.`, 'Photos')
        : out({ type: 'none' }, humanize(e.key), 'This form is not available for this job type; ask dispatch.');
    }
    const label = e.fileKind === 'photo' ? 'Take photo' : `Add ${humanize(e.fileKind)}`;
    return out({ type: 'file', fileKind: e.fileKind, tag: e.tag }, label, `${e.message.replace(/^./, (c) => c.toUpperCase())} · needed before “${e.step.name}”.`, 'Photos');
  }
  if (runnable) {
    const needs = fieldsStepNeeds(runnable);
    return out({ type: 'transition', t: runnable }, needs ? `${runnable.name}…` : runnable.name,
      needs ? `Asks for: ${runnable.failures.map((f) => failureText(f, schema).replace(/^Needs: /, '')).join(', ')}.` : 'Everything it needs is in.', runnable.name);
  }
  if (booking?.status === 'on_site') return out({ type: 'booking', booking, to: 'completed' }, 'Finish visit', 'Nothing else for you on this job right now. Tells dispatch the crew is done here.', 'Finish visit');
  const blocked = steps[0];
  return out({ type: 'none' }, 'Nothing for you right now',
    blocked ? `“${blocked.name}” is waiting on: ${blocked.failures.map((f) => failureText(f, schema)).join('; ')}.` : 'The next step on this job belongs to the office or another team.');
}

/** The card itself. `run(action)` performs the action. */
export function nowCard(step, run) {
  const button = step.action.type === 'none' ? null
    : el('button', { type: 'button', class: 'primary big now-button', onclick: (e) => { const b = e.currentTarget; b.disabled = true; Promise.resolve(run(step.action)).finally(() => { b.disabled = false; }); } }, step.label);
  return el('section', { class: 'now-card', 'aria-labelledby': 'now-title' },
    el('h3', { id: 'now-title' }, 'Now'),
    button ?? el('p', { class: 'now-idle' }, step.label),
    step.hint ? el('p', { class: 'now-hint' }, step.hint) : null,
    step.phases.length > 1 ? el('ol', { class: 'phases', 'aria-label': 'Progress on this job' }, step.phases.map((p) => el('li', {
      class: p.done ? 'done' : p.now ? 'now' : '', 'aria-current': p.now ? 'step' : null,
    }, p.done ? `✓ ${p.label}` : p.label))) : null);
}
