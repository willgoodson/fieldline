// What a history entry says, in words.
import { cap, fmtDateTime, fmtWindow, humanize } from '@/shared/format';
import type { JobEvent } from './util';

// Event payloads differ per event type and are not typed by the contract, hence the loose records.
export function describeEvent(e: JobEvent): string {
  const d = (e.data ?? {}) as Record<string, any>;
  switch (e.type) {
    case 'job.created': return 'Created the job';
    case 'job.stage_changed': return `${cap(humanize(d.transition ?? 'moved'))}: ${humanize(d.from ?? '')} → ${humanize(d.to ?? '')}${d.comment ? ` (“${d.comment}”)` : ''}`;
    case 'job.updated': return `Edited ${Object.keys(d.changes ?? {}).map((k) => humanize(k.replace(/([A-Z])/g, ' $1').toLowerCase())).join(', ')}`;
    case 'job.assigned': return d.previousOrgId ? 'Moved to another company' : 'Assigned to a company';
    case 'hold.added': return `Put on hold: ${humanize(d.hold?.type)}${d.hold?.reason ? ` (${d.hold.reason})` : ''}`;
    case 'hold.cleared': return `Hold cleared: ${humanize(d.hold?.type)}${d.hold?.clearNote ? ` (${d.hold.clearNote})` : ''}`;
    case 'task.created': return `Task added: ${d.task?.title ?? ''}`;
    case 'task.updated': return `Task ${d.task?.title ?? ''}: ${d.changes?.status ? humanize(d.changes.status.to) : 'edited'}`;
    case 'task.completed': return `Task done: ${d.task?.title ?? ''}`;
    case 'assignment.created': return `Crew booked for ${d.assignment ? fmtWindow(d.assignment.windowStart, d.assignment.windowEnd) : 'a visit'}`;
    case 'assignment.updated': return `Booking ${d.assignment ? humanize(d.assignment.status) : 'changed'}`;
    case 'form.submitted': return `Form submitted: ${humanize(d.submission?.templateKey ?? '')}`;
    case 'attachment.added': return `File added: ${d.attachment?.filename ?? ''}`;
    case 'attachment.deleted': return `File removed: ${d.filename ?? d.attachment?.filename ?? ''}`;
    case 'usage.recorded': return `Time & materials recorded: ${humanize(d.usage?.code ?? '')}`;
    case 'usage.approved': return `Time & materials approved: ${humanize(d.usage?.code ?? '')}`;
    case 'usage.rejected': return `Time & materials rejected: ${humanize(d.usage?.code ?? '')}`;
    case 'job.sla_breached': return 'SLA breached';
    case 'job.notified': return `Alert sent: ${d.message ?? ''}`;
    case 'job.sent': return `Sent to ${humanize(d.target ?? '')}`;
    case 'usage.updated': return `Time & materials ${d.resubmitted ? 'fixed and resubmitted' : 'edited'}: ${humanize(d.usage?.code ?? '')}`;
    case 'usage.deleted': return `Time & materials deleted: ${humanize(d.usage?.code ?? '')}`;
    case 'job.external_ref_unlinked': return `Unlinked ${d.externalRef?.system}:${d.externalRef?.externalId}`;
    case 'job.dependency_added': return `Now waits for another job`;
    case 'job.dependency_removed': return `No longer waits for another job`;
    case 'job.external_ref_linked': return `Linked ${d.externalRef?.system}:${d.externalRef?.externalId}`;
    default: return cap(humanize(e.type.replace('.', ' ')));
  }
}

/** Who did it and when, for the line above the description. */
export function eventWho(e: JobEvent): string {
  const actor = ((e.data ?? {}) as Record<string, any>).actor as { name?: string } | undefined;
  return `${fmtDateTime(e.time)} · ${actor?.name ?? 'System'}`;
}
