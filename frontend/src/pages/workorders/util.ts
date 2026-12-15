// Helpers shared by the job list and the job page.
import type { Answer } from '@/shared/api';
import { hasScope, ownsDepartment, type Me } from '@/shared/app';

export type Job = Answer<'/jobs/{id}', 'get'>;
/** A job fetched with ?include=tasks,holds,transitions. */
export type FullJob = Job & { tasks: NonNullable<Job['tasks']>; holds: NonNullable<Job['holds']>; transitions: NonNullable<Job['transitions']> };
export type JobListItem = Answer<'/jobs', 'get'>['items'][number];
export type Assignment = Answer<'/jobs/{id}/assignments', 'get'>['items'][number];
export type UsageEntry = Answer<'/jobs/{id}/usage', 'get'>['items'][number];
export type JobEvent = Answer<'/jobs/{id}/history', 'get'>['events'][number];

export interface SlaInfo { due: string; mins: number; text: string; cls: 'overdue' | 'soon' | 'ok' }

/** SLA state for a chip: overdue, due soon (within 4 h) or fine. Null when there is no SLA or the job is finished. */
export function slaInfo(job: { stage: { slaDueAt: string | null; category: string } }): SlaInfo | null {
  const due = job.stage.slaDueAt;
  if (!due || !['open', 'active'].includes(job.stage.category)) return null;
  const mins = Math.round((Date.parse(due) - Date.now()) / 60_000);
  const abs = Math.abs(mins);
  const span = abs >= 2880 ? `${Math.round(abs / 1440)} d` : abs >= 60 ? `${Math.round(abs / 60)} h` : `${abs} min`;
  if (mins < 0) return { due, mins, text: `Overdue ${span}`, cls: 'overdue' };
  return { due, mins, text: mins < 240 ? `Due in ${span}` : `${span} left`, cls: mins < 240 ? 'soon' : 'ok' };
}

/** What the signed-in person may do, as far as the page can tell (the API has the last word). A department lead can look
 * at any job but changes only those whose stage is in one of their departments (`ownJob`). */
export function abilities(me: Me, job?: Pick<Job, 'stage'>) {
  const writes = hasScope(me, 'jobs:write');
  const ownJob = ownsDepartment(me, job?.stage?.department);
  const open = job ? ['open', 'active'].includes(job.stage.category) : true;
  const office = !['technician', 'contractor'].includes(me.role);
  return {
    ownJob,
    editJob: writes && ownJob && open && office,
    editDetails: writes && ownJob && open,
    holds: writes && ownJob && open,
    tasks: writes,
    taskDept: (dept: string) => writes && (!['technician', 'contractor', 'department_lead'].includes(me.role) || !me.departments?.length || me.departments.includes(dept)),
    transition: hasScope(me, 'jobs:transition') && ownJob,
    recordUsage: writes,
    planDependencies: writes && ownJob && ['admin', 'dispatcher', 'department_lead', 'service'].includes(me.role),
    book: writes && ownJob && office,
    linkRecords: writes && ownJob && office,
    reviewUsage: ['admin', 'dispatcher', 'department_lead'].includes(me.role),
  };
}

export type Abilities = ReturnType<typeof abilities>;
