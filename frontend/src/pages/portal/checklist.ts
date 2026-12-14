// The job's checklist: workflow tasks as big tick boxes. Tasks of my departments can be ticked; others are shown
// read-only with their department. Ticks go straight to the API with signal and are queued as `updateTask` sync
// commands without it, so the list shows the tick at once either way.
import { api, ifMatch } from '@/shared/api';
import type { Me } from '@/shared/app';
import * as offline from './offline';
import type { Crew, FullJob, Task } from './types';

const LIVE = ['open', 'in_progress', 'done'];

/** My departments: the ones on my login plus my crews' departments (a contractor's login usually has none). */
export function myDepartments(me: Me | null, myCrews: Pick<Crew, 'department'>[] = []): Set<string> {
  return new Set([...(me?.departments ?? []), ...myCrews.map((c) => c.department).filter((d): d is string => !!d)]);
}

/** Tasks with ticks made offline applied, so the list matches what the tech did. */
export function withQueuedTicks(tasks: Task[] = []): Task[] {
  const queued = new Map(offline.pending().filter((c) => c.type === 'updateTask').map((c) => [c.taskId, c.payload?.status as Task['status']]));
  return tasks.map((t) => (queued.has(t.id) ? { ...t, status: queued.get(t.id) as Task['status'], queued: true } : t));
}

export const liveTasks = (tasks: Task[] = []): Task[] => tasks.filter((t) => LIVE.includes(t.status));
export const isMine = (t: Task, depts: Set<string>): boolean => depts.has(t.department);
/** Open tasks I can tick: what the Now card waits on. */
export const openMine = (tasks: Task[], depts: Set<string>): Task[] => liveTasks(tasks).filter((t) => t.status !== 'done' && isMine(t, depts));

/** Mine first, open before done; others last. */
export function sortedTasks(tasks: Task[], depts: Set<string>): Task[] {
  const order = (t: Task) => (isMine(t, depts) ? 0 : 2) + (t.status === 'done' ? 1 : 0);
  return [...liveTasks(tasks)].sort((a, b) => order(a) - order(b));
}

/** Tick or untick one task. Returns 'done' (sent) or 'queued'; throws an API refusal. */
export async function setTask(job: Pick<FullJob, 'id' | 'number'>, task: Task, done: boolean): Promise<'done' | 'queued'> {
  const status = done ? 'done' : 'open';
  try {
    await api.patch('/tasks/{id}', { path: { id: task.id }, body: { status }, headers: ifMatch(task.version) });
    return 'done';
  } catch (err) {
    if (!offline.isNetworkError(err)) throw err;
    // Queued in order: tick then untick replays as both, ending in the right state.
    offline.enqueue({ type: 'updateTask', taskId: task.id, jobId: job.id, jobNumber: job.number, payload: { status }, label: `${done ? 'Ticked' : 'Unticked'}: ${task.title}` });
    return 'queued';
  }
}
