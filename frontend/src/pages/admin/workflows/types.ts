import type { Answer, Body } from '@/shared/api';
import type { JobType } from '@/shared/reference';

/** A guard or an action: a `type` and whatever settings that type has. */
export interface Item { type: string; [k: string]: unknown }
export interface Stage { key: string; name: string; category: string; department?: string; slaHours?: number; description?: string; [k: string]: unknown }
export interface Transition { key: string; name: string; from: string[]; to: string; roles?: string[]; description?: string; guards?: Item[]; actions?: Item[]; [k: string]: unknown }
export interface Definition { initialStage: string; stages: Stage[]; transitions: Transition[]; onCreate?: Item[]; [k: string]: unknown }

export type WorkflowRow = Answer<'/workflows', 'get'>['items'][number];
export type VersionRef = WorkflowRow['versions'][number];
/** A version or the draft: its name and definition. */
export interface DefRow { name: string; version?: number; definition: Definition }

export interface Lookups {
  departments: { key: string; name: string }[];
  targets: { key: string; name: string }[];
  forms: { key: string; name: string }[];
  jobTypes: JobType[];
  workflowKey?: string | null;
}
export const EMPTY_LOOKUPS: Lookups = { departments: [], targets: [], forms: [], jobTypes: [] };

export type Json = Record<string, unknown>;

/** The contract types a definition more strictly than the editor, which also holds drafts that are not valid yet. */
export const asBody = (d: Definition): Body<'/workflows/{key}/draft', 'put'>['definition'] => d as unknown as Body<'/workflows/{key}/draft', 'put'>['definition'];
