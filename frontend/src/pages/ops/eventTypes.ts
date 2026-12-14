/** Event types Fieldline emits, grouped by prefix (README "Event types"). */
export const EVENT_GROUPS: [string, string[]][] = [
  ['job', ['job.created', 'job.updated', 'job.assigned', 'job.stage_changed', 'job.completed', 'job.cancelled', 'job.external_ref_linked',
    'job.external_ref_updated', 'job.dependency_added', 'job.dependency_removed', 'job.dependencies_met', 'job.workflow_migrated',
    'job.sla_breached', 'job.sent', 'job.notified']],
  ['task', ['task.created', 'task.updated', 'task.completed']],
  ['hold', ['hold.added', 'hold.cleared']],
  ['assignment', ['assignment.created', 'assignment.updated']],
  ['crew', ['crew.created', 'crew.updated']],
  ['form', ['form.submitted']],
  ['form_template', ['form_template.published']],
  ['attachment', ['attachment.added', 'attachment.deleted']],
  ['usage', ['usage.recorded', 'usage.updated', 'usage.approved', 'usage.rejected', 'usage.deleted']],
  ['workflow', ['workflow.published']],
];

/** Same rule the API applies to each entry. */
export const EVENT_PATTERN = /^(\*|[a-z_]+(\.[a-z_]+)*(\.\*)?)$/;

/** Splits typed event types ("job.*, task.completed") into a list; throws on one the API would refuse. */
export function parseEventTypes(text: string): string[] {
  const list = [...new Set(text.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean))];
  const bad = list.filter((t) => !EVENT_PATTERN.test(t));
  if (bad.length) throw new Error(`Event types: "${bad.join('", "')}" ${bad.length === 1 ? 'is' : 'are'} not valid. Use an exact type (task.completed), a prefix ending in .* (job.*), or * for everything.`);
  return list;
}

/** The types in the text box, leniently: what is valid now, or the raw words while typing. */
export function readEventTypes(text: string): string[] {
  try { return parseEventTypes(text); } catch { return text.split(/[\s,]+/).filter(Boolean); }
}
