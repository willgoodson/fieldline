// The job's checklist: workflow tasks as big tick boxes. Tasks of my departments can be ticked; others are shown
// read-only with their department. Ticks go straight to the API with signal and are queued as `updateTask` sync
// commands without it, so the list shows the tick at once either way.
import { api, el, humanize } from '/shared/app.js';
import * as offline from './offline.js';

const LIVE = ['open', 'in_progress', 'done'];

/** My departments: the ones on my login plus my crews' departments (a contractor's login usually has none). */
export function myDepartments(me, myCrews = []) {
  return new Set([...(me?.departments ?? []), ...myCrews.map((c) => c.department).filter(Boolean)]);
}

/** Tasks with ticks made offline applied, so the list matches what the tech did. */
export function withQueuedTicks(tasks = []) {
  const queued = new Map(offline.pending().filter((c) => c.type === 'updateTask').map((c) => [c.taskId, c.payload.status]));
  return tasks.map((t) => (queued.has(t.id) ? { ...t, status: queued.get(t.id), queued: true } : t));
}

export const liveTasks = (tasks = []) => tasks.filter((t) => LIVE.includes(t.status));
export const isMine = (t, depts) => depts.has(t.department);
/** Open tasks I can tick: what the Now card waits on. */
export const openMine = (tasks, depts) => liveTasks(tasks).filter((t) => t.status !== 'done' && isMine(t, depts));

/** Tick or untick one task. Returns 'done' (sent) or 'queued'; throws an API refusal. */
export async function setTask(job, task, done) {
  const status = done ? 'done' : 'open';
  try {
    await api('PATCH', `/tasks/${task.id}`, { status }, { 'if-match': `"${task.version}"` });
    return 'done';
  } catch (err) {
    if (!offline.isNetworkError(err)) throw err;
    // Queued in order: tick then untick replays as both, ending in the right state.
    offline.enqueue({ type: 'updateTask', taskId: task.id, jobId: job.id, jobNumber: job.number, payload: { status }, label: `${done ? 'Ticked' : 'Unticked'}: ${task.title}` });
    return 'queued';
  }
}

/**
 * The checklist block. `onChange(task, done)` runs when a box is ticked; the caller saves and re-renders.
 * Returns null when the job has no live tasks.
 */
export function checklistBlock(tasks, depts, { onChange, block }) {
  const live = liveTasks(tasks);
  if (!live.length) return null;
  // Mine first, open before done; others last.
  const order = (t) => (isMine(t, depts) ? 0 : 2) + (t.status === 'done' ? 1 : 0);
  const sorted = [...live].sort((a, b) => order(a) - order(b));
  const mine = live.filter((t) => isMine(t, depts));
  const doneCount = mine.filter((t) => t.status === 'done').length;
  const summary = mine.length ? el('span', { class: 'muted small' }, `${doneCount} of ${mine.length} done`) : null;
  return block('Checklist', summary,
    el('ul', { class: 'checklist', id: 'checklist' }, sorted.map((t) => {
      const can = isMine(t, depts);
      const box = el('input', { type: 'checkbox', checked: t.status === 'done', disabled: !can, 'data-task-id': t.id });
      box.addEventListener('change', () => { box.disabled = true; onChange(t, box.checked); });
      return el('li', { class: `check-item${t.status === 'done' ? ' is-done' : ''}${can ? '' : ' not-mine'}` },
        el('label', {}, box,
          el('span', { class: 'check-text' },
            el('span', { class: 'check-title' }, t.title),
            t.description ? el('span', { class: 'muted small' }, t.description) : null,
            can ? (t.queued ? el('span', { class: 'muted small' }, 'Saved · waiting for signal') : null)
              : el('span', { class: 'muted small' }, `${humanize(t.department)} department`))));
    })));
}
