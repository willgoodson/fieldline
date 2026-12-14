// Plain-language rules: a guard or an action as a sentence.
import { humanize } from '@/shared/format';
import type { Item, Lookups } from './types';

const scopeText = (s: unknown, dflt: string) => ((s ?? dflt) === 'stage' ? ' in this stage' : '');
const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);

export function guardText(g: Item): string {
  switch (g.type) {
    case 'requiredFields': return `Job fields filled in: ${list(g.fields).join(', ')}`;
    case 'requiredInput': return `Asks the person for: ${list(g.fields).join(', ')}`;
    case 'noOpenHolds': return g.holdTypes ? `No open holds of type ${list(g.holdTypes).map(humanize).join(', ')}` : 'No open holds';
    case 'tasksComplete': return `All tasks done${scopeText(g.scope, 'stage')}${g.department ? ` for ${humanize(g.department)}` : ''}`;
    case 'fieldIn': return `${String(g.field)} is one of: ${list(g.values).join(', ')}`;
    case 'hasLocation': return 'Job has a location';
    case 'assignedOrg': return 'Job is assigned to an organization';
    case 'hasAssignment': return 'A crew is booked';
    case 'formSubmitted': return `Form “${humanize(g.form)}” submitted${scopeText(g.scope, 'job')}`;
    case 'attachments': return `At least ${String(g.min)} ${g.kind ? humanize(g.kind) : 'attachment'}${g.min === 1 ? '' : 's'}${g.tag ? ` tagged “${String(g.tag)}”` : ''}${scopeText(g.scope, 'job')}`;
    case 'dependenciesComplete': return 'Every job it depends on is done';
    case 'childrenComplete': return `No child job still open${g.jobTypes ? ` (${list(g.jobTypes).map(humanize).join(', ')})` : ''}, and at least ${String(g.min ?? 1)} done`;
    case 'usageRecorded': return `At least ${String(g.min ?? 1)} ${String(g.code ?? (g.kind ? humanize(g.kind) : 'time & material'))} entr${(g.min ?? 1) === 1 ? 'y' : 'ies'} recorded`;
    case 'usageReviewed': return 'All time & material entries reviewed';
    default: return JSON.stringify(g);
  }
}

export function actionText(a: Item, lookups: Pick<Lookups, 'targets'>): string {
  switch (a.type) {
    case 'createTask': return `Creates a ${humanize(a.department)} task: “${String(a.title)}”${a.dueInHours ? ` (due in ${String(a.dueInHours)} h)` : ''}`;
    case 'addHold': return `Puts the job on hold: ${humanize(a.holdType)}${a.ownerDepartment ? ` (owned by ${humanize(a.ownerDepartment)})` : ''}`;
    case 'clearHolds': return a.holdTypes ? `Clears holds: ${list(a.holdTypes).map(humanize).join(', ')}` : 'Clears all holds';
    case 'cancelOpenTasks': return 'Cancels open tasks';
    case 'createChildJobs': {
      const jobs = (Array.isArray(a.jobs) ? a.jobs : []) as { title: string; jobType: string; dependsOn?: string[] }[];
      return `Creates child jobs: ${jobs.map((j) => `${j.title} (${humanize(j.jobType)})${j.dependsOn?.length ? ` after ${j.dependsOn.join(' + ')}` : ''}`).join('; ')}`;
    }
    case 'send': {
      const t = lookups.targets.find((x) => x.key === a.target);
      return `Sends the job to ${t?.name ?? humanize(a.target)}${a.note ? `: ${String(a.note)}` : ''}`;
    }
    case 'notify': {
      const to = (a.to ?? {}) as { assignedCrew?: boolean; departments?: string[]; roles?: string[] };
      const who = [to.assignedCrew ? 'booked crew' : null, to.departments?.length ? to.departments.map(humanize).join(', ') : null, to.roles?.length ? to.roles.map(humanize).join(', ') : null].filter(Boolean);
      return `Notifies ${who.join(' + ') || 'nobody yet'}${a.urgent ? ' (urgent)' : ''}: “${String(a.message ?? '')}”${a.target ? ` and sends it to ${humanize(a.target)}` : ''}`;
    }
    default: return JSON.stringify(a);
  }
}
