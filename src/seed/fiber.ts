import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { withTx, type Db } from '../db/pool.js';
import { newId } from '../lib/ids.js';
import type { WorkflowDefinition } from '../workflow/definition.js';
import { latestPublished, publishDraft, saveDraft } from '../workflow/repo.js';

/**
 * Starter configuration for a fiber utility. Everything here is ordinary data
 * that admins can change through the API; nothing in the code depends on it.
 * The data lives in <repo>/seed/fiber.json, shared with the Go server's `fieldline seed`.
 */

type JsonSchema = Record<string, unknown>;
interface FiberSeed {
  departments: { key: string; name: string }[];
  workflows: Record<string, { name: string; definition: WorkflowDefinition }>;
  customFieldSchemas: Record<string, JsonSchema>;
  jobTypes: { key: string; name: string; workflow: string; schema: string; priority: string }[];
  usageCodes: { code: string; kind: 'labor' | 'material' | 'equipment' | 'unit'; name: string; unit: string }[];
  formTemplates: { key: string; name: string; description: string; jobTypes: string[]; schema: JsonSchema; ui: Record<string, unknown> }[];
}

// <repo>/seed/fiber.json, from both src/seed/ and dist/seed/.
const SEED_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'seed', 'fiber.json');
const seed = JSON.parse(readFileSync(SEED_FILE, 'utf8')) as FiberSeed;

export const DEPARTMENTS: [string, string][] = seed.departments.map((d) => [d.key, d.name]);

const SYSTEM_ACTOR = { clientId: 'system', name: 'seed', role: 'admin' };

export const DROP_INSTALL_WORKFLOW = seed.workflows.drop_install!.definition;
export const DROP_INSTALL_SCHEMA = seed.customFieldSchemas.drop_install!;
export const FIBER_CUT_WORKFLOW = seed.workflows.fiber_cut!.definition;
export const FIBER_CUT_SCHEMA = seed.customFieldSchemas.fiber_cut!;
export const CONSTRUCTION_WORKFLOW = seed.workflows.construction_work!.definition;
export const SPLICING_WORKFLOW = seed.workflows.splicing_work!.definition;
export const ACCEPTANCE_TEST_WORKFLOW = seed.workflows.acceptance_test!.definition;
export const FTTH_PROJECT_WORKFLOW = seed.workflows.ftth_project!.definition;
export const FTTH_PROJECT_SCHEMA = seed.customFieldSchemas.ftth_project!;
export const USAGE_CODES = seed.usageCodes;
/** Starter field forms. */
export const FORM_TEMPLATES = seed.formTemplates;

// In order: ftth_build comes last because its createChildJobs action names the job types before it.
const JOB_TYPES = seed.jobTypes.map((jt) => ({
  key: jt.key,
  name: jt.name,
  workflow: jt.workflow,
  workflowName: seed.workflows[jt.workflow]!.name,
  definition: seed.workflows[jt.workflow]!.definition,
  schema: seed.customFieldSchemas[jt.schema]!,
  priority: jt.priority,
}));

/** Idempotent: only inserts what is missing, never overwrites admin changes. */
/**
 * With `upgradeWorkflows`, a seeded workflow whose code definition differs from
 * its latest published version is published as a new version (existing jobs
 * keep theirs). Without it the seed never changes what admins have published.
 */
export async function seedFiber(db: Db, log: (m: string) => void = () => {}, opts: { upgradeWorkflows?: boolean } = {}) {
  await withTx(db, async (tx) => {
    for (const [key, name] of DEPARTMENTS) {
      await tx.query('INSERT INTO departments (key, name) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING', [key, name]);
    }
    await tx.query(
      `INSERT INTO orgs (id, key, name, kind) VALUES ($1, 'utility', 'Utility (internal)', 'internal') ON CONFLICT (key) DO NOTHING`,
      [newId('org')],
    );
    for (const jt of JOB_TYPES) {
      const latest = await latestPublished(tx, jt.workflow);
      if (!latest || (opts.upgradeWorkflows && !isDeepStrictEqual(JSON.parse(JSON.stringify(jt.definition)), latest.definition))) {
        await saveDraft(tx, jt.workflow, jt.workflowName, jt.definition);
        const published = await publishDraft(tx, jt.workflow, SYSTEM_ACTOR);
        log(`published workflow ${jt.workflow} v${published.version}`);
      }
      const { rowCount } = await tx.query(
        `INSERT INTO job_types (key, name, workflow_key, custom_field_schema, default_priority)
         VALUES ($1, $2, $3, $4, $5) ON CONFLICT (key) DO NOTHING`,
        [jt.key, jt.name, jt.workflow, jt.schema, jt.priority],
      );
      if (rowCount) log(`created job type ${jt.key}`);
    }
    for (const c of USAGE_CODES) {
      const { rowCount } = await tx.query(
        'INSERT INTO usage_codes (code, kind, name, unit) VALUES ($1, $2, $3, $4) ON CONFLICT (code) DO NOTHING',
        [c.code, c.kind, c.name, c.unit],
      );
      if (rowCount) log(`created usage code ${c.code}`);
    }
    for (const f of FORM_TEMPLATES) {
      if (opts.upgradeWorkflows) {
        const { rows } = await tx.query<{ version: number; job_types: string[]; schema: unknown }>(
          'SELECT version, job_types, schema FROM form_templates WHERE key = $1 ORDER BY version DESC LIMIT 1', [f.key]);
        const latest = rows[0];
        if (latest && (!isDeepStrictEqual(latest.job_types, f.jobTypes) || !isDeepStrictEqual(latest.schema, JSON.parse(JSON.stringify(f.schema))))) {
          await tx.query(
            `INSERT INTO form_templates (id, key, version, name, description, job_types, schema, ui, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'system')`,
            [newId('frm'), f.key, latest.version + 1, f.name, f.description, f.jobTypes, f.schema, f.ui],
          );
          log(`published form ${f.key} v${latest.version + 1}`);
          continue;
        }
      }
      const { rowCount } = await tx.query(
        `INSERT INTO form_templates (id, key, version, name, description, job_types, schema, ui, created_by)
         SELECT $1, $2, 1, $3, $4, $5, $6, $7, 'system'
         WHERE NOT EXISTS (SELECT 1 FROM form_templates WHERE key = $2)`,
        [newId('frm'), f.key, f.name, f.description, f.jobTypes, f.schema, f.ui],
      );
      if (rowCount) log(`created form ${f.key} v1`);
    }
  });
}
