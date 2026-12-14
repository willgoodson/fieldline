// The "Now" card: the single next thing to do on a job, worked out from the data (booking status, the workflow's
// transitions and why each is blocked, the job's tasks and the evidence still missing), never from the job type.
//
// Order: On my way → I'm on site → safety checklist → checklist → missing photos and forms → the workflow step
// (for example "Start install" or "Submit for QA") → Finish visit. Right after "I'm on site" the job's start step
// comes up on its own when it is allowed, because nothing before it is missing.
import { failureText, fieldsStepNeeds, type GuardFailure, type JsonSchema } from '@/shared/fields';
import { humanize } from '@/shared/format';
import type { QueuedCommand } from './offline';
import { openMine } from './checklist';
import type { Assignment, Booking, FormSubmission, FullJob, Task, Template, Transition } from './types';

/** The booking statuses a crew moves through. */
export const BOOKING_FLOW: Record<string, { to: string; label: string }> = {
  scheduled: { to: 'en_route', label: 'On my way' },
  en_route: { to: 'on_site', label: "I'm on site" },
  on_site: { to: 'completed', label: 'Finish visit' },
};

// Steps this login can never take (wrong role or org) are someone else's job.
const NOT_MINE = ['scope', 'role', 'org', 'department'];
export const myTransitions = (job: Pick<FullJob, 'transitions'>): Transition[] =>
  (job.transitions ?? []).filter((t) => !t.failures.some((f) => NOT_MINE.includes(f.guard)));

// A safety form is recognised by its template key or name, so any workflow's safety checklist is put first.
export const isSafetyTemplate = (tpl: { key?: string; name?: string } | null | undefined, key?: string): boolean =>
  /safety/i.test(`${key ?? ''} ${tpl?.key ?? ''} ${tpl?.name ?? ''}`);

export type Missing =
  | { kind: 'form'; key: string; template: Template | null; safety: boolean; step: Transition }
  | { kind: 'file'; fileKind: string; tag?: string; required?: unknown; have?: unknown; message: string; step: Transition };

/** Evidence the blocked steps still wait for, de-duplicated: forms and files. */
export function missingEvidence(job: Pick<FullJob, 'transitions'>, templates: Template[]): Missing[] {
  const seen = new Set<string>();
  const out: Missing[] = [];
  for (const t of myTransitions(job).filter((x) => !x.allowed)) {
    for (const f of t.failures) {
      if (f.guard === 'formSubmitted') {
        const key = String(f.details?.form ?? '');
        if (seen.has(`form:${key}`)) continue;
        seen.add(`form:${key}`);
        const template = templates.find((x) => x.key === key) ?? null;
        out.push({ kind: 'form', key, template, safety: isSafetyTemplate(template, key), step: t });
      } else if (f.guard === 'attachments') {
        const d = (f.details ?? {}) as { kind?: string; tag?: string; required?: unknown; have?: unknown };
        const fileKind = d.kind ?? 'photo';
        const k = `att:${fileKind}:${d.tag ?? ''}`;
        if (seen.has(k)) continue;
        seen.add(k);
        out.push({ kind: 'file', fileKind, tag: d.tag, required: d.required, have: d.have, message: f.message, step: t });
      }
    }
  }
  return out;
}

/** My live booking on this job: the one my crew is working or will work next. */
export function myBooking(asg: Assignment[], myCrewIds: Set<string>): Assignment | null {
  const live = asg.filter((a) => myCrewIds.has(a.crewId) && !['cancelled', 'completed'].includes(a.status));
  const rank: Record<string, number> = { on_site: 0, en_route: 1, scheduled: 2 };
  return live.sort((a, b) => ((rank[a.status] ?? 3) - (rank[b.status] ?? 3)) || (Date.parse(a.windowStart) - Date.parse(b.windowStart)))[0] ?? null;
}

export type NowAction =
  | { type: 'booking'; booking: Assignment | Booking; to: string }
  | { type: 'form'; template: Template }
  | { type: 'checklist' }
  | { type: 'file'; fileKind: string; tag?: string }
  | { type: 'transition'; t: Transition }
  | { type: 'none' };
export interface Phase { label: string; done: boolean; now: boolean }
export interface NowStep { action: NowAction; label: string; hint: string; phases: Phase[] }

/** What to do next. */
export function nextStep(o: {
  job: FullJob; booking: Assignment | null; tasks: Task[]; depts: Set<string>; templates: Template[];
  forms: FormSubmission[]; queued?: QueuedCommand[]; schema: JsonSchema | null | undefined;
}): NowStep {
  const { job, booking, tasks, depts, templates, forms, queued = [], schema } = o;
  const closed = ['done', 'cancelled'].includes(job.stage?.category);
  const steps = closed ? [] : myTransitions(job).filter((t) => !/cancel/i.test(`${t.key} ${t.to}`));
  const evidence = closed ? [] : missingEvidence(job, templates);
  const safety = evidence.filter((e): e is Extract<Missing, { kind: 'form' }> => e.kind === 'form' && e.safety);
  const other = evidence.filter((e) => !(e.kind === 'form' && e.safety));
  const open = openMine(tasks, depts);
  const mineTotal = tasks.filter((t) => depts.has(t.department) && ['open', 'in_progress', 'done'].includes(t.status)).length;
  const runnable = steps.find((t) => t.allowed) ?? steps.find((t) => fieldsStepNeeds(t));
  const queuedStep = queued.find((c) => c.type === 'transition');
  const safetyDone = forms.some((f) => isSafetyTemplate(templates.find((x) => x.key === f.templateKey), f.templateKey));

  // The strip of phases under the button: what is done, what is now, what is left.
  const atSite = ['on_site', 'completed'].includes(booking?.status ?? '');
  const phases: { label: string; done: boolean }[] = [];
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

  const out = (action: NowAction, label: string, hint: string, now?: string): NowStep => {
    const i = phases.findIndex((p) => !p.done && (now === undefined || p.label.startsWith(now)));
    return { action, label, hint, phases: phases.map((p, j) => ({ ...p, now: j === i })) };
  };
  const closedWord = job.stage.category === 'done' ? 'closed' : 'cancelled';

  if (queuedStep) return out({ type: 'none' }, `${queuedStep.label} is saved`, 'It is sent automatically when you have signal; the next step shows after that.');
  if (booking?.status === 'scheduled') return out({ type: 'booking', booking, to: 'en_route' }, 'On my way', 'Tells dispatch you are heading to this job.', 'On my way');
  if (booking?.status === 'en_route') return out({ type: 'booking', booking, to: 'on_site' }, "I'm on site", 'Tap when you arrive.', 'On site');
  if (closed) {
    return booking ? out({ type: 'booking', booking, to: 'completed' }, 'Finish visit', `This job is ${humanize(closedWord)}. Finish your visit.`, 'Finish visit')
      : out({ type: 'none' }, 'Nothing to do', `This job is ${closedWord}.`);
  }
  const s = safety[0];
  if (s) {
    return s.template ? out({ type: 'form', template: s.template }, `Fill “${s.template.name}”`, `Needed before “${s.step.name}”.`, 'Safety')
      : out({ type: 'none' }, humanize(s.key), 'This form is not available for this job type; ask dispatch.');
  }
  if (open.length) return out({ type: 'checklist' }, `Checklist: ${open.length} left`, open.slice(0, 3).map((t) => t.title).join(' · '), 'Checklist');
  const e = other[0];
  if (e) {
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
      needs ? `Asks for: ${runnable.failures.map((f) => failureText(f as GuardFailure, schema).replace(/^Needs: /, '')).join(', ')}.` : 'Everything it needs is in.', runnable.name);
  }
  if (booking?.status === 'on_site') return out({ type: 'booking', booking, to: 'completed' }, 'Finish visit', 'Nothing else for you on this job right now. Tells dispatch the crew is done here.', 'Finish visit');
  const blocked = steps[0];
  return out({ type: 'none' }, 'Nothing for you right now',
    blocked ? `“${blocked.name}” is waiting on: ${blocked.failures.map((f) => failureText(f as GuardFailure, schema)).join('; ')}.` : 'The next step on this job belongs to the office or another team.');
}
