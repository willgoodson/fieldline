// The "Now" card: the single next thing to do on a job, worked out from the data (booking status, the workflow's
// transitions and why each is blocked, the job's tasks and the evidence still missing), never from the job type.
//
// Order: On my way → Check in at site → safety checklist → checklist → missing photos and forms → the workflow step
// (for example "Start install" or "Submit for QA") → Finish visit. Right after "Check in at site" the job's start step
// comes up on its own when it is allowed, because nothing before it is missing.
import { failureText, fieldsStepNeeds, type GuardFailure, type JsonSchema } from '@/shared/fields';
import { humanize } from '@/shared/format';
import type { QueuedCommand } from './offline';
import { openMine } from './checklist';
import type { Assignment, Booking, FormSubmission, FullJob, Task, Template, Transition } from './types';

/** The booking statuses a crew moves through. */
export const BOOKING_FLOW: Record<string, { to: string; label: string }> = {
  scheduled: { to: 'en_route', label: 'On my way' },
  en_route: { to: 'on_site', label: 'Check in at site' },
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

// Jobs whose "Photos & forms" phase has shown, so the phase stays once the last photo is in and the count does not shrink.
const PHASES_KEY = 'fieldline.field.phases';
const seenPhases = (): Record<string, string[]> => { try { return JSON.parse(localStorage.getItem(PHASES_KEY) ?? '{}') as Record<string, string[]>; } catch { return {}; } };
const phaseSeen = (jobId: string, key: string): boolean => !!seenPhases()[jobId]?.includes(key);
function rememberPhase(jobId: string, key: string): void {
  if (phaseSeen(jobId, key)) return;
  try { localStorage.setItem(PHASES_KEY, JSON.stringify({ ...seenPhases(), [jobId]: [...(seenPhases()[jobId] ?? []), key] })); } catch { /* storage full: the count may shrink, nothing else */ }
}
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

  // The strip of phases under the button. The list is fixed by what the job has (a booking, a safety form, my checklist
  // items, evidence, workflow steps), never by what is left right now, so "Step 3 of 6" keeps its size. Each phase is
  // done only when its work is really done (booking status, a submitted safety form, a complete checklist, nothing
  // missing, the workflow step taken), never because the current phase comes after it.
  const safetyTpl = templates.find((x) => isSafetyTemplate(x)) ?? null;
  const status = booking?.status;
  const phases: { key: string; label: string; done: boolean }[] = [];
  if (booking) phases.push({ key: 'travel', label: 'On my way', done: status === 'en_route' || status === 'on_site' }, { key: 'site', label: 'On site', done: status === 'on_site' });
  if (safety.length || safetyDone || safetyTpl) phases.push({ key: 'safety', label: 'Safety', done: safetyDone && !safety.length });
  if (mineTotal) phases.push({ key: 'checklist', label: 'Checklist', done: !open.length });
  if (other.length) rememberPhase(job.id, 'photos');
  if (other.length || phaseSeen(job.id, 'photos')) phases.push({ key: 'photos', label: 'Photos & forms', done: !other.length });
  if (steps.length) rememberPhase(job.id, 'steps');
  // Steps only the office can take are not the crew's phase. Once one has been mine it stays, done when none is left.
  if (steps.length || phaseSeen(job.id, 'steps')) phases.push({ key: 'steps', label: (runnable ?? steps[0])?.name ?? 'Job steps', done: !steps.length });
  if (booking) phases.push({ key: 'finish', label: 'Finish visit', done: false });

  const out = (action: NowAction, label: string, hint: string, now?: string): NowStep => {
    const i = phases.findIndex((p) => p.key === now);
    return { action, label, hint, phases: phases.map((p, j) => ({ label: p.label, done: p.done && j !== i, now: j === i })) };
  };
  // Nothing for me here (or it is all done): no progress strip, so it never reads "2 of 2 · last step".
  const idle = (label: string, hint: string): NowStep => ({ action: { type: 'none' }, label, hint, phases: [] });
  const closedWord = job.stage.category === 'done' ? 'closed' : 'cancelled';

  if (queuedStep) return out({ type: 'none' }, `${queuedStep.label} is saved`, 'It is sent automatically when you have signal; the next step shows after that.', 'steps');
  if (booking?.status === 'scheduled') return out({ type: 'booking', booking, to: 'en_route' }, 'On my way', 'Tells dispatch you are heading to this job.', 'travel');
  if (booking?.status === 'en_route') return out({ type: 'booking', booking, to: 'on_site' }, 'Check in at site', 'Tap when you arrive. Tells dispatch you are at the address.', 'site');
  if (closed) {
    return booking ? out({ type: 'booking', booking, to: 'completed' }, 'Finish visit', `This job is ${humanize(closedWord)}. Finish your visit.`, 'finish')
      : idle('Nothing to do', `This job is ${closedWord}.`);
  }
  if (booking?.status === 'on_site' && safetyTpl && !safetyDone && !safety.length) {
    return out({ type: 'form', template: safetyTpl }, `Fill “${safetyTpl.name}”`, 'Do this on arrival, before the work starts.', 'safety');
  }
  const s = safety[0];
  if (s) {
    return s.template ? out({ type: 'form', template: s.template }, `Fill “${s.template.name}”`, `Needed before “${s.step.name}”.`, 'safety')
      : out({ type: 'none' }, humanize(s.key), 'This form is not available for this job type; ask dispatch.');
  }
  if (open.length) return out({ type: 'checklist' }, `Checklist: ${open.length} left`, open.slice(0, 3).map((t) => t.title).join(' · '), 'checklist');
  const e = other[0];
  if (e) {
    if (e.kind === 'form') {
      return e.template ? out({ type: 'form', template: e.template }, `Fill “${e.template.name}”`, `Needed before “${e.step.name}”.`, 'photos')
        : out({ type: 'none' }, humanize(e.key), 'This form is not available for this job type; ask dispatch.');
    }
    const label = e.fileKind === 'photo' ? 'Take photo' : `Add ${humanize(e.fileKind)}`;
    return out({ type: 'file', fileKind: e.fileKind, tag: e.tag }, label, `${e.message.replace(/^./, (c) => c.toUpperCase())} · needed before “${e.step.name}”.`, 'photos');
  }
  if (runnable) {
    const needs = fieldsStepNeeds(runnable);
    return out({ type: 'transition', t: runnable }, needs ? `${runnable.name}…` : runnable.name,
      needs ? `Asks for: ${runnable.failures.map((f) => failureText(f as GuardFailure, schema).replace(/^Needs: /, '')).join(', ')}.` : 'Everything it needs is in.', 'steps');
  }
  if (booking?.status === 'on_site') return out({ type: 'booking', booking, to: 'completed' }, 'Finish visit', 'Nothing else for you on this job right now. Tells dispatch the crew is done here.', 'finish');
  // Something is queued (a finished visit, a tick): say it is safe on the phone instead of "the office has it".
  if (queued.length) return idle('Saved on this phone', 'Your changes are sent automatically when you have signal.');
  const blocked = steps[0];
  return idle('Nothing for you right now',
    blocked ? `“${blocked.name}” is waiting on: ${blocked.failures.map((f) => failureText(f as GuardFailure, schema)).join('; ')}.` : 'The next step on this job belongs to the office or another team.');
}
