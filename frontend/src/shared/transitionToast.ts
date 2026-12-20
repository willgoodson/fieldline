// What a workflow step reports when it worked: the result, not the button that was pressed.
// "JOB-2026-000012 moved to Scheduled", "JOB-2026-000012 cancelled".
export function transitionMessage(number: string, step: { name: string }, result?: { stage?: { name?: string; category?: string } } | null): string {
  const stage = result?.stage;
  if (stage?.category === 'cancelled') return `${number} cancelled`;
  if (stage?.name) return `${number} moved to ${stage.name}`;
  return `${number}: ${step.name} done`;
}
