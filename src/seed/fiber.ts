import { isDeepStrictEqual } from 'node:util';
import { withTx, type Db } from '../db/pool.js';
import { newId } from '../lib/ids.js';
import type { WorkflowDefinition } from '../workflow/definition.js';
import { latestPublished, publishDraft, saveDraft } from '../workflow/repo.js';

/**
 * Starter configuration for a fiber utility. Everything here is ordinary data
 * that admins can change through the API; nothing in the code depends on it.
 */

export const DEPARTMENTS: [string, string][] = [
  ['scheduling', 'Scheduling & Dispatch'],
  ['locates', 'Locates (811)'],
  ['field_ops', 'Field Operations'],
  ['construction', 'Construction'],
  ['splicing', 'Splicing'],
  ['engineering', 'Engineering'],
  ['permitting', 'Permitting'],
  ['qa', 'Quality Assurance'],
  ['billing', 'Billing & Activation'],
  ['noc', 'Network Operations Center'],
];

const SYSTEM_ACTOR = { clientId: 'system', name: 'seed', role: 'admin' };

export const DROP_INSTALL_WORKFLOW: WorkflowDefinition = {
  initialStage: 'received',
  stages: [
    { key: 'received', name: 'Received', category: 'open', department: 'scheduling', slaHours: 48 },
    { key: 'scheduled', name: 'Scheduled', category: 'active', department: 'scheduling' },
    { key: 'locate_pending', name: 'Locate Pending', category: 'active', department: 'locates', slaHours: 72 },
    { key: 'ready', name: 'Ready for Install', category: 'active', department: 'field_ops' },
    { key: 'in_progress', name: 'Install In Progress', category: 'active', department: 'field_ops' },
    { key: 'qa_review', name: 'QA Review', category: 'active', department: 'qa', slaHours: 24 },
    { key: 'activation', name: 'Activation & Billing', category: 'active', department: 'billing', slaHours: 24 },
    { key: 'closed', name: 'Closed', category: 'done' },
    { key: 'cancelled', name: 'Cancelled', category: 'cancelled' },
  ],
  transitions: [
    {
      key: 'schedule', name: 'Schedule install', from: ['received'], to: 'scheduled',
      roles: ['dispatcher', 'department_lead', 'service'],
      guards: [{ type: 'requiredFields', fields: ['scheduled_date', 'appointment_window'] }, { type: 'hasLocation' }, { type: 'hasAssignment' }],
      actions: [{ type: 'notify', to: { assignedCrew: true }, message: 'You are booked on {number}: {title} ({address})' }],
    },
    {
      key: 'reschedule', name: 'Reschedule', from: ['scheduled', 'ready'], to: 'scheduled',
      roles: ['dispatcher', 'department_lead', 'service'],
      guards: [{ type: 'requiredInput', fields: ['scheduled_date'] }],
    },
    {
      key: 'request_locate', name: 'Request 811 locate', from: ['scheduled'], to: 'locate_pending',
      roles: ['dispatcher', 'department_lead', 'service'],
      actions: [
        { type: 'addHold', holdType: 'locate_pending', reason: 'Waiting for 811 locate marks', ownerDepartment: 'locates', expectedClearInHours: 72 },
        { type: 'createTask', department: 'locates', title: 'Submit 811 locate request', dueInHours: 4 },
        { type: 'send', target: 'onecall' },
      ],
    },
    {
      key: 'ready_no_dig', name: 'Ready (no digging needed)', from: ['scheduled'], to: 'ready',
      description: 'Aerial drops and existing conduit need no locate.',
      roles: ['dispatcher', 'department_lead'],
      guards: [{ type: 'fieldIn', field: 'install_method', values: ['aerial', 'existing_conduit'] }],
    },
    {
      key: 'locates_complete', name: 'Locates complete', from: ['locate_pending'], to: 'ready',
      guards: [{ type: 'noOpenHolds' }, { type: 'tasksComplete' }],
      actions: [{ type: 'notify', to: { assignedCrew: true }, message: 'Locates are marked for {number} ({address}): ready to dig' }],
    },
    {
      key: 'start_install', name: 'Start install', from: ['ready'], to: 'in_progress',
      roles: ['technician', 'contractor', 'dispatcher', 'department_lead'],
      guards: [{ type: 'noOpenHolds' }],
      // The install checklist in the field app. Only `ready` leads here, and QA sends work back with qa_reject, so these are created once.
      actions: [
        { type: 'createTask', department: 'field_ops', title: 'Mount ONT/NID' },
        { type: 'createTask', department: 'field_ops', title: 'Place and bury drop' },
        { type: 'createTask', department: 'field_ops', title: 'Light level at ONT' },
        { type: 'createTask', department: 'field_ops', title: 'Customer walkthrough' },
      ],
    },
    {
      key: 'submit_for_qa', name: 'Submit for QA', from: ['in_progress'], to: 'qa_review',
      roles: ['technician', 'contractor', 'department_lead'],
      guards: [
        { type: 'requiredFields', fields: ['drop_length_ft', 'ont_serial', 'light_level_dbm'] },
        { type: 'formSubmitted', form: 'site_safety' },
        // The crew's install checklist is finished before the job leaves the field.
        { type: 'tasksComplete', department: 'field_ops', scope: 'job' },
        { type: 'attachments', kind: 'photo', min: 3 },
      ],
    },
    {
      key: 'qa_reject', name: 'Send back to field', from: ['qa_review'], to: 'in_progress',
      roles: ['department_lead'],
      guards: [{ type: 'requiredInput', fields: ['qa_rejection_reason'] }],
      actions: [{ type: 'notify', to: { assignedCrew: true }, message: 'QA sent {number} back to the field: see the QA notes', urgent: true }],
    },
    {
      key: 'qa_approve', name: 'Approve install', from: ['qa_review'], to: 'activation',
      roles: ['department_lead'],
      actions: [{ type: 'createTask', department: 'billing', title: 'Activate service and start billing', dueInHours: 24 }],
    },
    {
      key: 'close', name: 'Close job', from: ['activation'], to: 'closed',
      roles: ['department_lead', 'service'],
      guards: [{ type: 'tasksComplete', scope: 'job' }],
      actions: [{ type: 'send', target: 'billing' }],
    },
    {
      key: 'cancel', name: 'Cancel', from: ['*'], to: 'cancelled',
      roles: ['dispatcher', 'department_lead', 'service'],
      guards: [{ type: 'requiredInput', fields: ['cancel_reason'] }],
      actions: [{ type: 'cancelOpenTasks' }, { type: 'clearHolds', note: 'job cancelled' }],
    },
  ],
};

export const DROP_INSTALL_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    service_tier: { type: 'string' },
    scheduled_date: { type: 'string', format: 'date' },
    appointment_window: { enum: ['am', 'pm', 'all_day'] },
    install_method: { enum: ['aerial', 'underground', 'existing_conduit'] },
    locate_ticket_number: { type: 'string' },
    drop_length_ft: { type: 'number', minimum: 0, maximum: 5000 },
    ont_serial: { type: 'string', minLength: 4 },
    light_level_dbm: { type: 'number', minimum: -40, maximum: 0 },
    qa_rejection_reason: { type: 'string' },
    qa_notes: { type: 'string' },
    cancel_reason: { type: 'string' },
  },
};

export const FIBER_CUT_WORKFLOW: WorkflowDefinition = {
  initialStage: 'reported',
  onCreate: [
    { type: 'createTask', department: 'noc', title: 'Identify affected circuits and customers', dueInHours: 0.5 },
    { type: 'notify', to: { roles: ['dispatcher'], departments: ['noc'] }, message: 'Fiber cut reported: {title}', urgent: true, target: 'oncall' },
  ],
  stages: [
    { key: 'reported', name: 'Reported', category: 'open', department: 'noc', slaHours: 0.5 },
    { key: 'dispatched', name: 'Crew Dispatched', category: 'active', department: 'field_ops', slaHours: 2 },
    { key: 'on_site', name: 'On Site', category: 'active', department: 'field_ops' },
    { key: 'restoring', name: 'Splicing / Restoring', category: 'active', department: 'splicing', slaHours: 6 },
    { key: 'restored', name: 'Restored (verifying)', category: 'active', department: 'noc', slaHours: 4 },
    { key: 'closed', name: 'Closed', category: 'done' },
    { key: 'cancelled', name: 'Cancelled / False Alarm', category: 'cancelled' },
  ],
  transitions: [
    {
      key: 'dispatch', name: 'Dispatch crew (emergency)', from: ['reported'], to: 'dispatched',
      description: 'Emergency work: the locate is requested but does not block dispatch. Book the crew first: the alert goes to them.',
      roles: ['dispatcher', 'department_lead', 'service'],
      guards: [{ type: 'hasLocation' }, { type: 'hasAssignment' }],
      actions: [
        { type: 'createTask', department: 'locates', title: 'File emergency 811 locate', dueInHours: 1 },
        { type: 'notify', to: { assignedCrew: true }, message: 'EMERGENCY: fiber cut {number} at {address}. Head out now.', urgent: true, target: 'oncall' },
      ],
    },
    {
      key: 'arrive', name: 'Arrived on site', from: ['dispatched'], to: 'on_site', roles: ['technician', 'contractor', 'dispatcher', 'department_lead'],
      // The on-site checklist in the field app. Only `dispatched` leads here, so these are created once.
      actions: [
        { type: 'createTask', department: 'field_ops', title: 'Secure the site and set up traffic control' },
        { type: 'createTask', department: 'field_ops', title: 'Photograph the damage' },
        { type: 'createTask', department: 'field_ops', title: 'Find both cable ends and estimate the slack needed' },
      ],
    },
    {
      key: 'begin_restoration', name: 'Begin restoration', from: ['on_site'], to: 'restoring',
      roles: ['technician', 'contractor', 'department_lead'],
      guards: [
        { type: 'requiredFields', fields: ['cut_cause', 'fiber_count'] },
        { type: 'formSubmitted', form: 'site_safety', scope: 'stage' },
        // The on-site checklist (traffic control, damage photos, cable ends) comes before splicing starts.
        { type: 'tasksComplete', department: 'field_ops', scope: 'stage' },
      ],
    },
    {
      key: 'restore', name: 'Service restored', from: ['restoring'], to: 'restored',
      roles: ['technician', 'contractor', 'department_lead'],
      guards: [{ type: 'requiredFields', fields: ['restored_at', 'otdr_verified'] }],
      actions: [{ type: 'createTask', department: 'noc', title: 'Confirm all circuits are back up', dueInHours: 1 }],
    },
    {
      key: 'close', name: 'Close', from: ['restored'], to: 'closed',
      roles: ['department_lead', 'dispatcher', 'service'],
      guards: [{ type: 'tasksComplete', scope: 'job' }, { type: 'requiredFields', fields: ['permanent_repair_needed'] }],
    },
    {
      key: 'cancel', name: 'Cancel / false alarm', from: ['*'], to: 'cancelled',
      roles: ['dispatcher', 'department_lead', 'service'],
      guards: [{ type: 'requiredInput', fields: ['cancel_reason'] }],
      actions: [{ type: 'cancelOpenTasks' }, { type: 'clearHolds', note: 'job cancelled' }],
    },
  ],
};

export const FIBER_CUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    noc_alarm_id: { type: 'string' },
    cut_cause: { enum: ['dig_in', 'vehicle', 'weather', 'rodent', 'fire', 'vandalism', 'unknown', 'other'] },
    fiber_count: { type: 'integer', minimum: 1 },
    affected_customers: { type: 'integer', minimum: 0 },
    restored_at: { type: 'string', format: 'date-time' },
    otdr_verified: { type: 'boolean' },
    permanent_repair_needed: { type: 'boolean' },
    cancel_reason: { type: 'string' },
  },
};

/** Starter field forms. */
// ---------------------------------------------------------------------------
// Phase 3: build projects and the department work they break into
// ---------------------------------------------------------------------------

/**
 * One shape for crew work owned by a department: plan → schedule → work → review → complete.
 * Work cannot start until everything it depends on is done and the site safety
 * checklist is in; it cannot be submitted without the evidence and quantities
 * the department needs; a lead accepts it only after time & materials are reviewed.
 */
function departmentWork(department: string, submitGuards: WorkflowDefinition['transitions'][number]['guards']): WorkflowDefinition {
  return {
    initialStage: 'planned',
    stages: [
      { key: 'planned', name: 'Planned', category: 'open', department },
      { key: 'scheduled', name: 'Scheduled', category: 'active', department },
      { key: 'in_progress', name: 'Work In Progress', category: 'active', department },
      { key: 'review', name: 'Lead Review', category: 'active', department, slaHours: 48 },
      { key: 'complete', name: 'Complete', category: 'done' },
      { key: 'cancelled', name: 'Cancelled', category: 'cancelled' },
    ],
    transitions: [
      { key: 'schedule', name: 'Schedule crew', from: ['planned'], to: 'scheduled', roles: ['dispatcher', 'department_lead', 'service'], guards: [{ type: 'hasAssignment' }] },
      {
        key: 'start_work', name: 'Start work', from: ['scheduled'], to: 'in_progress',
        roles: ['technician', 'contractor', 'department_lead', 'dispatcher'],
        guards: [{ type: 'dependenciesComplete' }, { type: 'noOpenHolds' }, { type: 'formSubmitted', form: 'site_safety', scope: 'stage' }],
      },
      { key: 'submit_work', name: 'Submit for review', from: ['in_progress'], to: 'review', roles: ['technician', 'contractor', 'department_lead'], guards: submitGuards },
      {
        key: 'return_work', name: 'Send back to crew', from: ['review'], to: 'in_progress', roles: ['department_lead', 'dispatcher'],
        guards: [{ type: 'requiredInput', fields: ['review_notes'] }],
        actions: [{ type: 'notify', to: { assignedCrew: true }, message: '{number} was sent back for fixes: see the review notes', urgent: true }],
      },
      {
        key: 'accept_work', name: 'Accept work', from: ['review'], to: 'complete', roles: ['department_lead', 'dispatcher'],
        guards: [{ type: 'usageReviewed' }], actions: [{ type: 'send', target: 'billing' }],
      },
      { key: 'cancel', name: 'Cancel', from: ['*'], to: 'cancelled', roles: ['dispatcher', 'department_lead'] },
    ],
  };
}

export const CONSTRUCTION_WORKFLOW = departmentWork('construction', [
  { type: 'usageRecorded', kind: 'unit' },
  { type: 'attachments', kind: 'as_built', min: 1 },
  { type: 'attachments', kind: 'photo', min: 2 },
]);
export const SPLICING_WORKFLOW = departmentWork('splicing', [
  { type: 'usageRecorded', code: 'UNIT-SPLICE' },
  { type: 'formSubmitted', form: 'otdr_test', scope: 'stage' },
]);
export const ACCEPTANCE_TEST_WORKFLOW = departmentWork('qa', [
  { type: 'formSubmitted', form: 'otdr_test', scope: 'stage' },
  { type: 'attachments', kind: 'document', tag: 'test_report', min: 1 },
]);

const WORK_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    planned_feet: { type: 'number', minimum: 0 },
    fiber_count: { type: 'integer', minimum: 1 },
    closure_id: { type: 'string' },
    review_notes: { type: 'string' },
    notes: { type: 'string' },
  },
};

export const FTTH_PROJECT_WORKFLOW: WorkflowDefinition = {
  initialStage: 'design',
  stages: [
    { key: 'design', name: 'Engineering Design', category: 'open', department: 'engineering', slaHours: 240 },
    { key: 'permitting', name: 'Permitting', category: 'active', department: 'permitting', slaHours: 720 },
    { key: 'construction', name: 'Construction', category: 'active', department: 'construction' },
    { key: 'closeout', name: 'Closeout', category: 'active', department: 'billing', slaHours: 120 },
    { key: 'complete', name: 'Complete', category: 'done' },
    { key: 'cancelled', name: 'Cancelled', category: 'cancelled' },
  ],
  transitions: [
    {
      key: 'submit_permits', name: 'Design done: file permits', from: ['design'], to: 'permitting', roles: ['department_lead', 'dispatcher'],
      guards: [{ type: 'requiredFields', fields: ['homes_passed', 'route_feet'] }, { type: 'hasLocation' }],
      actions: [
        { type: 'createTask', department: 'permitting', title: 'File right-of-way permit', dueInHours: 120 },
        { type: 'createTask', department: 'permitting', title: 'Pole attachment application', dueInHours: 120 },
      ],
    },
    {
      key: 'release_construction', name: 'Permits approved: release to construction', from: ['permitting'], to: 'construction',
      roles: ['department_lead', 'dispatcher'],
      guards: [{ type: 'tasksComplete', department: 'permitting' }],
      actions: [{
        type: 'createChildJobs',
        jobs: [
          { key: 'bore', jobType: 'underground_bore', title: 'Underground bore' },
          { key: 'aerial', jobType: 'aerial_construction', title: 'Aerial strand & lash' },
          { key: 'splice', jobType: 'fiber_splicing', title: 'Splicing', dependsOn: ['bore', 'aerial'] },
          { key: 'test', jobType: 'acceptance_test', title: 'Acceptance testing', dependsOn: ['splice'] },
        ],
      }],
    },
    {
      key: 'start_closeout', name: 'All work done: close out', from: ['construction'], to: 'closeout', roles: ['department_lead', 'dispatcher'],
      guards: [{ type: 'childrenComplete' }],
      actions: [
        { type: 'createTask', department: 'billing', title: 'Reconcile contractor pay against approved units' },
        { type: 'createTask', department: 'engineering', title: 'Update GIS with as-builts' },
      ],
    },
    {
      key: 'complete', name: 'Complete project', from: ['closeout'], to: 'complete', roles: ['department_lead', 'dispatcher'],
      guards: [{ type: 'tasksComplete' }, { type: 'usageReviewed' }],
    },
    { key: 'cancel', name: 'Cancel project', from: ['*'], to: 'cancelled', roles: ['admin', 'department_lead'], actions: [{ type: 'cancelOpenTasks' }] },
  ],
};

export const FTTH_PROJECT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    area: { type: 'string' },
    homes_passed: { type: 'integer', minimum: 1 },
    route_feet: { type: 'number', minimum: 1 },
    budget_usd: { type: 'number', minimum: 0 },
  },
};

export const USAGE_CODES: { code: string; kind: 'labor' | 'material' | 'equipment' | 'unit'; name: string; unit: string }[] = [
  { code: 'LAB-TECH', kind: 'labor', name: 'Field technician', unit: 'h' },
  { code: 'LAB-SPLICER', kind: 'labor', name: 'Splicer', unit: 'h' },
  { code: 'LAB-FOREMAN', kind: 'labor', name: 'Foreman', unit: 'h' },
  { code: 'EQ-BUCKET', kind: 'equipment', name: 'Bucket truck', unit: 'h' },
  { code: 'EQ-DRILL', kind: 'equipment', name: 'Directional drill', unit: 'h' },
  { code: 'UNIT-BORE-FT', kind: 'unit', name: 'Directional bore', unit: 'ft' },
  { code: 'UNIT-STRAND-FT', kind: 'unit', name: 'Aerial strand & lash', unit: 'ft' },
  { code: 'UNIT-SPLICE', kind: 'unit', name: 'Fusion splice', unit: 'ea' },
  { code: 'MAT-FIBER-144', kind: 'material', name: '144ct loose-tube fiber', unit: 'ft' },
  { code: 'MAT-DROP', kind: 'material', name: 'Drop cable', unit: 'ft' },
  { code: 'MAT-CLOSURE', kind: 'material', name: 'Splice closure', unit: 'ea' },
  { code: 'MAT-HANDHOLE', kind: 'material', name: 'Handhole', unit: 'ea' },
];

export const FORM_TEMPLATES = [
  {
    key: 'site_safety',
    name: 'Site Safety Checklist',
    description: 'Completed by the crew lead on arrival, before work starts.',
    jobTypes: [] as string[],
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['ppe_worn', 'traffic_control', 'overhead_hazards', 'underground_marked', 'crew_lead'],
      properties: {
        ppe_worn: { type: 'boolean' },
        traffic_control: { enum: ['not_needed', 'cones', 'flagger', 'lane_closure'] },
        overhead_hazards: { type: 'boolean' },
        underground_marked: { enum: ['yes', 'no', 'not_applicable'] },
        crew_lead: { type: 'string', minLength: 2 },
        notes: { type: 'string' },
      },
    },
    ui: {
      order: ['crew_lead', 'ppe_worn', 'traffic_control', 'overhead_hazards', 'underground_marked', 'notes'],
      labels: {
        ppe_worn: 'All crew wearing PPE', traffic_control: 'Traffic control', overhead_hazards: 'Overhead hazards present',
        underground_marked: 'Underground utilities marked', crew_lead: 'Crew lead', notes: 'Notes',
      },
      widgets: { notes: 'textarea' },
    },
  },
  {
    key: 'otdr_test',
    name: 'OTDR Test Result',
    description: 'Per-fiber OTDR trace summary after splicing or restoration.',
    jobTypes: ['fiber_cut', 'fiber_splicing', 'acceptance_test'],
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['wavelength_nm', 'fibers'],
      properties: {
        wavelength_nm: { enum: [1310, 1550, 1625] },
        fibers: {
          type: 'array', minItems: 1,
          items: {
            type: 'object', additionalProperties: false, required: ['fiber', 'loss_db', 'pass'],
            properties: { fiber: { type: 'integer', minimum: 1 }, loss_db: { type: 'number' }, length_m: { type: 'number' }, pass: { type: 'boolean' } },
          },
        },
      },
    },
    ui: { labels: { wavelength_nm: 'Wavelength (nm)', fibers: 'Fibers tested' } },
  },
];

const JOB_TYPES = [
  { key: 'drop_install', name: 'Residential Drop Install', workflow: 'drop_install', workflowName: 'Drop Install', definition: DROP_INSTALL_WORKFLOW, schema: DROP_INSTALL_SCHEMA, priority: 'normal' },
  { key: 'fiber_cut', name: 'Fiber Cut / Outage', workflow: 'fiber_cut', workflowName: 'Fiber Cut Restoration', definition: FIBER_CUT_WORKFLOW, schema: FIBER_CUT_SCHEMA, priority: 'emergency' },
  { key: 'underground_bore', name: 'Underground Bore', workflow: 'construction_work', workflowName: 'Construction Work', definition: CONSTRUCTION_WORKFLOW, schema: WORK_SCHEMA, priority: 'normal' },
  { key: 'aerial_construction', name: 'Aerial Strand & Lash', workflow: 'construction_work', workflowName: 'Construction Work', definition: CONSTRUCTION_WORKFLOW, schema: WORK_SCHEMA, priority: 'normal' },
  { key: 'fiber_splicing', name: 'Fiber Splicing', workflow: 'splicing_work', workflowName: 'Splicing Work', definition: SPLICING_WORKFLOW, schema: WORK_SCHEMA, priority: 'normal' },
  { key: 'acceptance_test', name: 'Acceptance Testing', workflow: 'acceptance_test', workflowName: 'Acceptance Testing', definition: ACCEPTANCE_TEST_WORKFLOW, schema: WORK_SCHEMA, priority: 'normal' },
  // Last: its createChildJobs action names the job types above, which must exist when it is validated.
  { key: 'ftth_build', name: 'FTTH Build Project', workflow: 'ftth_project', workflowName: 'FTTH Build Project', definition: FTTH_PROJECT_WORKFLOW, schema: FTTH_PROJECT_SCHEMA, priority: 'normal' },
] as const;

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
