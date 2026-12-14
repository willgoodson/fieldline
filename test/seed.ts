/** The starter configuration the tests compare against: the same seed/fiber.json that `fieldline seed` loads. */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { WorkflowDefinition } from './workflow-def.js';

type JsonSchema = Record<string, unknown>;
interface FiberSeed {
  workflows: Record<string, { name: string; definition: WorkflowDefinition }>;
  customFieldSchemas: Record<string, JsonSchema>;
  formTemplates: { key: string; name: string; description: string; jobTypes: string[]; schema: JsonSchema; ui: Record<string, unknown> }[];
}
const seed = JSON.parse(readFileSync(path.resolve(import.meta.dirname, '..', 'seed', 'fiber.json'), 'utf8')) as FiberSeed;

export const DROP_INSTALL_WORKFLOW = seed.workflows.drop_install!.definition;
export const DROP_INSTALL_SCHEMA = seed.customFieldSchemas.drop_install!;
export const FIBER_CUT_SCHEMA = seed.customFieldSchemas.fiber_cut!;
export const FTTH_PROJECT_SCHEMA = seed.customFieldSchemas.ftth_project!;
export const FORM_TEMPLATES = seed.formTemplates;
