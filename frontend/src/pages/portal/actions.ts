// What a tech does on a job: booking status, workflow steps, can't finish, forms, photos and notes. Each one is sent
// now, or queued as a sync command (offline.ts) when the phone has no signal, and says so.
import { reactive } from 'vue';
import { api, ifMatch, type Body } from '@/shared/api';
import { confirmDialog, askFields } from '@/shared/dialogs';
import type { AddCommentCommand } from '@/shared/components/NotesThread.vue';
import type { FormTemplate } from '@/shared/evidence';
import { failureText, fieldsFromSchema, fieldsStepNeeds, stepFieldSpecs, type GuardFailure, type JsonSchema } from '@/shared/fields';
import { humanize } from '@/shared/format';
import { describeError } from '@/shared/problem';
import { toast } from '@/shared/toast';
import { UPLOAD_ACCEPT, withType } from '@/shared/upload';
import { setTask } from './checklist';
import { askWithDraft, clearDraft, draftKey } from './drafts';
import { downscaleImage } from './gallery';
import * as offline from './offline';
import { loadLists, loadUsageList, openJob, state } from './store';
import type { Assignment, Booking, FormSubmission, FullJob, Task, Template, Transition, UsageEntry } from './types';

type JobRef = { id: string; number: string };

/** Online: do it now. No signal: queue it as a sync command and say so. */
export async function doOrQueue(job: JobRef, now: () => Promise<unknown>, command: Omit<offline.QueuedCommand, 'id' | 'clientTime' | 'jobId' | 'jobNumber'>, savedMsg: string): Promise<'done' | 'queued'> {
  try {
    await now();
    return 'done';
  } catch (err) {
    if (!offline.isNetworkError(err)) throw err;
    offline.enqueue({ jobId: job.id, jobNumber: job.number, ...command });
    toast(`No signal. ${savedMsg} is saved on this phone and will be sent automatically.`, 'warn');
    return 'queued';
  }
}

const reload = (job: JobRef, quiet = false) => openJob(job.id, { quiet });

// ---------------------------------------------------------------------------
// Booking status: On my way, I'm on site, Finish visit
// ---------------------------------------------------------------------------

export async function setBookingStatus(a: Assignment | Booking, status: string, jobId: string): Promise<void> {
  if (status === 'completed' && !await confirmDialog({ title: 'Mark booking done?', message: 'This tells dispatch the crew has finished on site. It cannot be undone from here.', okLabel: 'Mark booking done' })) return;
  try {
    const job = state.jobs.find((j) => j.id === jobId) ?? { id: jobId, number: '' };
    // The words on the button the tech tapped ("On my way"), not the API's status name.
    const said = ({ en_route: 'On my way', on_site: "I'm on site", completed: 'Visit finished' } as Record<string, string>)[status] ?? humanize(status);
    const how = await doOrQueue(job, () => api.patch('/assignments/{id}', { path: { id: a.id }, body: { status } as never, headers: ifMatch(a.version) }),
      { type: 'updateAssignment', assignmentId: a.id, payload: { status }, label: `Booking: ${said}` }, `“${said}”`);
    if (how === 'done') toast(status === 'completed' ? 'Visit finished. Dispatch can see the crew is done here.' : `Sent: ${said}`);
  } catch (err) {
    toast((err as { status?: number }).status === 412 ? 'This booking changed. Showing the latest.' : describeError(err), 'err');
  }
  await Promise.all([loadLists(), state.selectedJobId === jobId ? openJob(jobId, { quiet: true }) : null]);
}

// ---------------------------------------------------------------------------
// Workflow steps
// ---------------------------------------------------------------------------

export async function runTransition(job: FullJob, t: Transition, schema: JsonSchema | null | undefined): Promise<void> {
  let input: Record<string, unknown> | undefined;
  const needs = fieldsStepNeeds({ allowed: t.allowed, failures: t.failures as GuardFailure[] });
  if (needs?.length) {
    const values = await askFields(t.name, stepFieldSpecs(needs, schema), { initial: job.customData, okLabel: t.name });
    if (!values) return;
    input = values;
  }
  try {
    const how = await doOrQueue(job, () => api.post('/jobs/{id}/transitions', { path: { id: job.id }, body: { transition: t.key, input } as never, headers: ifMatch(job.version) }),
      { type: 'transition', payload: { transition: t.key, ...(input ? { input } : {}) }, label: t.name }, `“${t.name}”`);
    if (how === 'done') toast(`${job.number}: ${t.name}`);
  } catch (err) {
    toast((err as { status?: number }).status === 412 ? 'This job changed since you opened it. Showing the latest.' : describeError(err), 'err');
  }
  await Promise.all([loadLists(), reload(job)]);
}

export const PROBLEMS: [string, string][] = [
  ['customer_unavailable', 'Customer not home / not available'],
  ['no_access', "Can't get access (gate, dog, locked)"],
  ['material_backorder', 'Missing material'],
  ['safety_issue', 'Unsafe to work'],
  ['weather', 'Weather'],
  ['needs_engineering', 'Needs engineering / different plan'],
  ['other', 'Something else'],
];

/** "Can't finish": put the job on hold with a reason dispatch can act on. Queues offline like everything else. */
export async function reportProblem(job: FullJob): Promise<void> {
  const values = await askFields(`${job.number}: report a problem`, [
    { name: 'type', label: "What's stopping you?", type: 'enum', options: PROBLEMS.map(([k]) => k), optionLabels: Object.fromEntries(PROBLEMS), required: true },
    { name: 'reason', label: 'Details for dispatch', type: 'textarea', required: true },
  ], { okLabel: 'Put on hold', intro: 'Dispatch sees this right away. You can lift the hold yourself once it is sorted.' });
  if (!values) return;
  const payload = { type: String(values.type), reason: String(values.reason) };
  try {
    const how = await doOrQueue(job, () => api.post('/jobs/{id}/holds', { path: { id: job.id }, body: payload as never }),
      { type: 'addHold', payload, label: `On hold: ${humanize(payload.type)}` }, 'The hold');
    if (how === 'done') toast(`${job.number} is on hold: dispatch can see why`);
  } catch (err) {
    toast(describeError(err), 'err');
  }
  await Promise.all([loadLists(), reload(job)]);
}

export async function liftHold(job: FullJob, h: { id: string; type: string }): Promise<void> {
  try {
    const payload = { holdIds: [h.id] };
    const how = await doOrQueue(job, () => api.post('/jobs/{id}/holds/clear', { path: { id: job.id }, body: payload as never }),
      { type: 'clearHolds', payload, label: `Hold lifted: ${humanize(h.type)}` }, 'Lifting the hold');
    if (how === 'done') toast('Hold lifted');
  } catch (err) {
    toast(describeError(err), 'err');
  }
  await Promise.all([loadLists(), reload(job)]);
}

export async function tickTask(job: FullJob, task: Task, done: boolean): Promise<void> {
  try {
    const how = await setTask(job, task, done);
    if (how === 'queued') toast('No signal. The tick is saved on this phone and will be sent automatically.', 'warn');
  } catch (err) {
    toast((err as { status?: number }).status === 412 ? 'This task changed since you opened the job. Showing the latest.' : describeError(err), 'err');
  }
  await reload(job, true);
}

// ---------------------------------------------------------------------------
// Notes (the thread is the shared NotesThread; it sends through here)
// ---------------------------------------------------------------------------

/** Sends a note now, or queues it as an `addComment` sync command with no signal. */
export async function sendNote(job: JobRef, cmd: AddCommentCommand): Promise<{ queued: boolean }> {
  const payload = { clientCommentId: cmd.clientCommentId, body: cmd.body, visibility: cmd.visibility };
  try {
    await api.post('/jobs/{id}/comments', { path: { id: job.id }, body: payload, headers: { 'idempotency-key': cmd.clientCommentId } });
    return { queued: false };
  } catch (err) {
    if (!offline.isNetworkError(err)) throw err;
    offline.enqueue({ id: cmd.clientCommentId, type: 'addComment', jobId: job.id, jobNumber: job.number, payload, label: 'Note' });
    return { queued: true };
  }
}

// ---------------------------------------------------------------------------
// Forms
// ---------------------------------------------------------------------------

/** The read-only view of a submitted form (SubmissionDialog.vue draws it). Resolves 'correct' on "Submit a correction". */
export const viewState = reactive<{ open: boolean; template: Template | null; submission: FormSubmission | null; canCorrect: boolean; resolve: ((v: 'close' | 'correct') => void) | null }>({
  open: false, template: null, submission: null, canCorrect: true, resolve: null,
});

function viewSubmission(template: Template | null, submission: FormSubmission, canCorrect: boolean): Promise<'close' | 'correct'> {
  return new Promise((resolve) => {
    viewState.template = template;
    viewState.submission = submission;
    viewState.canCorrect = canCorrect;
    viewState.resolve = resolve;
    viewState.open = true;
  });
}

export async function openSubmission(job: FullJob, submission: FormSubmission, template: Template | null): Promise<void> {
  const closed = ['done', 'cancelled'].includes(job.stage.category);
  if (await viewSubmission(template, submission, !closed && !!template) === 'correct' && template) {
    await fillForm(job, template, { initial: submission.data as Record<string, unknown>, correction: true });
  }
}

export async function fillForm(job: FullJob, template: Template, { initial = {}, correction = false }: { initial?: Record<string, unknown>; correction?: boolean } = {}): Promise<void> {
  const key = draftKey(job.id, template.key);
  const schema = template.schema as unknown as JsonSchema;
  const { values: data } = await askWithDraft(correction ? `Correction: ${template.name}` : template.name, fieldsFromSchema(schema, template.ui as FormTemplate['ui']), {
    key, initial, okLabel: correction ? 'Submit correction' : 'Submit form',
    intro: correction ? 'Starts from what was submitted. The first submission stays on record; this one is added after it.' : undefined,
  });
  if (!data) {
    await reload(job, true); // shows "(draft)" on the form's button
    return;
  }
  const location = await offline.currentPoint();
  const payload = { templateKey: template.key, templateVersion: template.version, data, capturedAt: new Date().toISOString(), clientSubmissionId: crypto.randomUUID(), ...(location ? { location } : {}) };
  try {
    const how = await doOrQueue(job, () => api.post('/jobs/{id}/forms', { path: { id: job.id }, body: payload as never }),
      { type: 'submitForm', payload, label: `Form: ${template.name}` }, `“${template.name}”`);
    clearDraft(key);
    if (how === 'done') toast(`${template.name} submitted`);
  } catch (err) {
    toast(`${describeError(err)}. Your answers are kept as a draft.`, 'err');
  }
  await reload(job, true);
}

// ---------------------------------------------------------------------------
// Photos and files
// ---------------------------------------------------------------------------

export const IMAGE_OR_DOC = UPLOAD_ACCEPT;

/** Upload now; with no signal, keep the file on the phone and upload it when signal is back. */
export async function uploadFile(job: JobRef, original: File, kind: string, tag: string): Promise<void> {
  const typed = withType(original);
  const file = await downscaleImage(typed).catch(() => typed);
  const location = kind === 'photo' ? await offline.currentPoint() : null;
  try {
    await offline.uploadNow(job.id, file, kind, tag, undefined, location);
    toast(`Uploaded ${file.name}`);
  } catch (err) {
    const e = err as { status?: number; body?: unknown; message?: string };
    const status = e.status ?? 0;
    const retryLater = offline.isNetworkError(err) || status === 408 || status === 429 || status >= 500;
    if (retryLater) {
      try {
        await offline.queueUpload(job.id, file, kind, tag, job.number, location);
        toast(e.status ? `${file.name} couldn't upload right now; it's saved on this phone and will retry.` : `No signal. ${file.name} is saved on this phone and will upload automatically.`, 'warn');
      } catch {
        toast(`${file.name}: no signal, and this phone cannot store it for later. Try again with signal.`, 'err');
      }
      return;
    }
    toast(`${file.name}: ${e.body ? describeError(err) : e.message}`, 'err');
  }
}

/** Opens the camera (or file picker) straight away from a tap, then uploads. Resolves when done or cancelled. */
export function pickAndUpload(job: JobRef, kind: string, tag: string, camera: boolean): Promise<void> {
  const input = Object.assign(document.createElement('input'), { type: 'file', className: 'visually-hidden', accept: camera ? 'image/*' : IMAGE_OR_DOC, multiple: !camera });
  input.setAttribute('aria-label', 'Choose a file');
  if (camera) input.setAttribute('capture', 'environment');
  document.body.append(input);
  return new Promise((resolve) => {
    const done = () => { input.remove(); resolve(); };
    input.addEventListener('change', async () => {
      for (const f of [...(input.files ?? [])]) await uploadFile(job, f, kind, tag);
      done();
      await reload(job, true);
    });
    input.addEventListener('cancel', done);
    input.click();
  });
}

// ---------------------------------------------------------------------------
// Time & materials
// ---------------------------------------------------------------------------

export const usageEdit = reactive<{ open: boolean; job: FullJob | null; entry: UsageEntry | null }>({ open: false, job: null, entry: null });
export const editUsage = (job: FullJob, entry: UsageEntry | null = null): void => { usageEdit.job = job; usageEdit.entry = entry; usageEdit.open = true; };

/** Withdraw an entry that is not approved yet. Needs signal (the office sees the deletion in the history). */
export async function deleteUsage(job: FullJob, entry: UsageEntry): Promise<void> {
  if (!await confirmDialog({
    title: `Delete ${entry.code} × ${entry.quantity}?`,
    message: 'It stops counting toward billing and pay. The office can still see that it was deleted.',
    okLabel: 'Delete entry', danger: true,
  })) return;
  try {
    await api.delete('/usage/{id}', { path: { id: entry.id } });
    toast('Entry deleted');
  } catch (err) {
    toast(offline.isNetworkError(err) ? 'No signal. Delete the entry once you have signal.' : describeError(err), 'err');
  }
  await Promise.all([loadUsageList(), openJob(job.id, { quiet: true })]);
}

/** Delete a stored document or as-built the signed-in person added (photos have their own delete in the viewer). */
export async function deleteFile(job: JobRef, file: { id: string; filename: string }): Promise<void> {
  if (!await confirmDialog({
    title: `Delete ${file.filename}?`,
    message: 'It no longer counts as evidence for this job. The office can still see that it was deleted.',
    okLabel: 'Delete file', danger: true,
  })) return;
  try {
    await api.delete('/attachments/{id}', { path: { id: file.id } });
    toast('File deleted');
  } catch (err) {
    toast(offline.isNetworkError(err) ? 'No signal. Delete the file once you have signal.' : describeError(err), 'err');
  }
  await openJob(job.id, { quiet: true });
}

export async function saveUsage(job: FullJob, entry: UsageEntry | null, body: { code: string; quantity: number; workDate: string; crewId: string | null; worker: string | null; notes: string | null }): Promise<void> {
  if (entry) {
    const how = await doOrQueue(job, () => api.patch('/usage/{id}', { path: { id: entry.id }, body: body as never, headers: ifMatch(entry.version) }),
      { type: 'updateUsage', usageId: entry.id, baseVersion: entry.version, payload: body, label: `T&M fix: ${body.code} × ${body.quantity}` }, 'This fix');
    if (how === 'done') toast('Entry resubmitted for review');
  } else {
    const payload = { ...body, clientEntryId: crypto.randomUUID() };
    const how = await doOrQueue(job, () => api.post('/jobs/{id}/usage', { path: { id: job.id }, body: payload as unknown as Body<'/jobs/{id}/usage', 'post'> }),
      { type: 'recordUsage', payload, label: `T&M: ${body.code} × ${body.quantity}` }, 'This entry');
    if (how === 'done') toast('Entry recorded');
  }
  await Promise.all([loadUsageList(), openJob(job.id, { quiet: true })]);
}
