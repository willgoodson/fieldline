import type { WorkflowRow } from './types';

/** 'published' | 'retired' | 'draft-only': where a workflow stands as a whole. */
export function lifecycle(w: WorkflowRow): 'published' | 'retired' | 'draft-only' {
  if (w.versions.some((v) => v.status === 'published')) return 'published';
  if (w.versions.some((v) => v.status === 'retired')) return 'retired';
  return 'draft-only';
}
