-- Phase 3: job dependencies, time & materials, workflow migrations.

-- A job cannot leave the stages guarded by `dependenciesComplete` until every
-- job it depends on is done. Cross-department hand-offs (bore -> splice -> test)
-- are expressed this way rather than in one giant workflow.
CREATE TABLE job_dependencies (
  job_id         text NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  depends_on_id  text NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  note           text,
  created_by     text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (job_id, depends_on_id),
  CHECK (job_id <> depends_on_id)
);
CREATE INDEX job_dependencies_reverse_idx ON job_dependencies (depends_on_id);

-- Reference cache of billable codes. The ERP owns the catalog (prices, stock);
-- the JMS only needs to know which codes exist, their kind and unit.
CREATE TABLE usage_codes (
  code          text PRIMARY KEY,
  kind          text NOT NULL CHECK (kind IN ('labor', 'material', 'equipment', 'unit')),
  name          text NOT NULL,
  unit          text NOT NULL,
  active        boolean NOT NULL DEFAULT true,
  external_ref  jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- Labor hours, materials used, equipment time and unit work (e.g. feet bored)
-- recorded against a job. Feeds billing and contractor pay once approved.
CREATE TABLE usage_entries (
  id               text PRIMARY KEY,
  job_id           text NOT NULL REFERENCES jobs(id),
  org_id           text NOT NULL REFERENCES orgs(id),
  crew_id          text REFERENCES crews(id),
  code             text NOT NULL REFERENCES usage_codes(code),
  kind             text NOT NULL,
  unit             text NOT NULL,
  quantity         numeric(12, 3) NOT NULL CHECK (quantity > 0),
  work_date        date NOT NULL,
  worker           text,
  notes            text,
  status           text NOT NULL CHECK (status IN ('submitted', 'approved', 'rejected', 'deleted')),
  stage            text NOT NULL,
  submitted_by     text NOT NULL,
  submitted_at     timestamptz NOT NULL DEFAULT now(),
  reviewed_by      text,
  reviewed_at      timestamptz,
  review_note      text,
  client_entry_id  text,
  version          integer NOT NULL DEFAULT 1,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (submitted_by, client_entry_id)
);
CREATE INDEX usage_entries_job_idx ON usage_entries (job_id) WHERE status <> 'deleted';
CREATE INDEX usage_entries_review_idx ON usage_entries (org_id, status, work_date);

-- Children created by a workflow's createChildJobs action carry the action's
-- key, so re-entering the stage never spawns the same child twice.
ALTER TABLE jobs ADD COLUMN spawn_key text;
CREATE UNIQUE INDEX jobs_parent_spawn_key_idx ON jobs (parent_id, spawn_key) WHERE spawn_key IS NOT NULL;
