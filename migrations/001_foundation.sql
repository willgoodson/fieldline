-- Phase 1 foundation schema: organization, configuration (job types + versioned
-- workflows), jobs and their tasks/holds/external refs, the append-only event
-- log (audit + change feed + outbox), webhooks and idempotency records.

CREATE EXTENSION IF NOT EXISTS postgis;

-- ---------------------------------------------------------------------------
-- Organization
-- ---------------------------------------------------------------------------

CREATE TABLE departments (
  key         text PRIMARY KEY CHECK (key ~ '^[a-z][a-z0-9_]*$'),
  name        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Organizations that do work: the utility itself and contractor companies.
CREATE TABLE orgs (
  id          text PRIMARY KEY,
  key         text NOT NULL UNIQUE CHECK (key ~ '^[a-z][a-z0-9_-]*$'),
  name        text NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('internal', 'contractor')),
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- API clients: services and (until OIDC lands) people. Secrets are scrypt hashes.
CREATE TABLE api_clients (
  id            text PRIMARY KEY,
  name          text NOT NULL,
  secret_hash   text NOT NULL,
  role          text NOT NULL CHECK (role IN ('admin', 'dispatcher', 'department_lead', 'technician', 'contractor', 'service', 'read_only')),
  scopes        text[] NOT NULL DEFAULT '{}',
  org_id        text REFERENCES orgs(id),
  departments   text[] NOT NULL DEFAULT '{}',
  active        boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (role <> 'contractor' OR org_id IS NOT NULL)
);

-- ---------------------------------------------------------------------------
-- Configuration
-- ---------------------------------------------------------------------------

-- Each workflow key has a sequence of immutable published versions. Jobs are
-- pinned to the exact version they were created under.
CREATE TABLE workflows (
  id            text PRIMARY KEY,
  key           text NOT NULL CHECK (key ~ '^[a-z][a-z0-9_]*$'),
  version       integer NOT NULL CHECK (version > 0),
  name          text NOT NULL,
  status        text NOT NULL CHECK (status IN ('draft', 'published', 'retired')),
  definition    jsonb NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  published_at  timestamptz,
  UNIQUE (key, version)
);
-- At most one draft per workflow key.
CREATE UNIQUE INDEX workflows_one_draft ON workflows (key) WHERE status = 'draft';

CREATE TABLE job_types (
  key                  text PRIMARY KEY CHECK (key ~ '^[a-z][a-z0-9_]*$'),
  name                 text NOT NULL,
  description          text,
  workflow_key         text NOT NULL,
  custom_field_schema  jsonb NOT NULL DEFAULT '{"type":"object"}',
  default_priority     text NOT NULL DEFAULT 'normal' CHECK (default_priority IN ('emergency', 'high', 'normal', 'low')),
  active               boolean NOT NULL DEFAULT true,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Jobs
-- ---------------------------------------------------------------------------

CREATE SEQUENCE job_number_seq;

CREATE TABLE jobs (
  id                  text PRIMARY KEY,
  number              text NOT NULL UNIQUE,
  job_type            text NOT NULL REFERENCES job_types(key),
  workflow_id         text NOT NULL REFERENCES workflows(id),
  stage               text NOT NULL,
  stage_category      text NOT NULL CHECK (stage_category IN ('open', 'active', 'done', 'cancelled')),
  department          text REFERENCES departments(key),       -- department owning the current stage
  stage_entered_at    timestamptz NOT NULL DEFAULT now(),
  sla_due_at          timestamptz,
  title               text NOT NULL,
  description         text,
  priority            text NOT NULL CHECK (priority IN ('emergency', 'high', 'normal', 'low')),
  location            geometry(Geometry, 4326),
  address             jsonb,
  parent_id           text REFERENCES jobs(id),
  assigned_org_id     text REFERENCES orgs(id),
  custom_data         jsonb NOT NULL DEFAULT '{}',
  version             integer NOT NULL DEFAULT 1,
  created_by          text NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  closed_at           timestamptz
);
CREATE INDEX jobs_stage_idx ON jobs (job_type, stage);
CREATE INDEX jobs_department_idx ON jobs (department) WHERE stage_category IN ('open', 'active');
CREATE INDEX jobs_assigned_org_idx ON jobs (assigned_org_id);
CREATE INDEX jobs_parent_idx ON jobs (parent_id);
CREATE INDEX jobs_created_at_idx ON jobs (created_at);
CREATE INDEX jobs_location_idx ON jobs USING gist (location);
CREATE INDEX jobs_custom_data_idx ON jobs USING gin (custom_data jsonb_path_ops);

-- Links to records in other systems (BSS order, 811 ticket, GIS feature...).
-- (system, external_id) is unique so source systems can address jobs by their own IDs.
CREATE TABLE job_external_refs (
  job_id       text NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  system       text NOT NULL CHECK (system ~ '^[a-z][a-z0-9_-]*$'),
  external_id  text NOT NULL,
  snapshot     jsonb,
  synced_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (system, external_id)
);
CREATE INDEX job_external_refs_job_idx ON job_external_refs (job_id);

CREATE TABLE tasks (
  id             text PRIMARY KEY,
  job_id         text NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  department     text NOT NULL REFERENCES departments(key),
  title          text NOT NULL,
  description    text,
  status         text NOT NULL CHECK (status IN ('open', 'in_progress', 'done', 'cancelled')),
  assignee       text,
  due_at         timestamptz,
  stage          text,           -- stage the task was created in (if created by workflow or during a stage)
  created_by     text NOT NULL,
  version        integer NOT NULL DEFAULT 1,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  completed_at   timestamptz
);
CREATE INDEX tasks_job_idx ON tasks (job_id);
CREATE INDEX tasks_department_open_idx ON tasks (department) WHERE status IN ('open', 'in_progress');

CREATE TABLE holds (
  id                 text PRIMARY KEY,
  job_id             text NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  type               text NOT NULL CHECK (type ~ '^[a-z][a-z0-9_]*$'),
  reason             text,
  owner_department   text REFERENCES departments(key),
  expected_clear_at  timestamptz,
  created_by         text NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  cleared_at         timestamptz,
  cleared_by         text,
  clear_note         text
);
CREATE INDEX holds_job_open_idx ON holds (job_id) WHERE cleared_at IS NULL;

-- ---------------------------------------------------------------------------
-- Events: audit log, change feed and transactional outbox in one table.
-- Rows are inserted in the same transaction as the change they describe, while
-- holding a transaction-scoped advisory lock, so `seq` order equals commit
-- order and a reader paging by seq can never skip an event.
-- ---------------------------------------------------------------------------

CREATE TABLE events (
  seq          bigserial PRIMARY KEY,
  id           text NOT NULL UNIQUE,
  type         text NOT NULL,
  subject      text,                  -- usually the job id
  job_id       text,                  -- denormalized for filtering/scoping (no FK: events outlive rows)
  actor        jsonb NOT NULL,        -- {clientId, name, role}
  request_id   text,
  data         jsonb NOT NULL,
  occurred_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX events_job_idx ON events (job_id, seq);
CREATE INDEX events_type_idx ON events (type, seq);

-- Append-only: refuse updates and deletes.
CREATE FUNCTION events_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'events is append-only';
END $$;
CREATE TRIGGER events_no_update BEFORE UPDATE OR DELETE ON events
  FOR EACH ROW EXECUTE FUNCTION events_append_only();

-- ---------------------------------------------------------------------------
-- Webhooks
-- ---------------------------------------------------------------------------

CREATE TABLE webhook_subscriptions (
  id            text PRIMARY KEY,
  name          text NOT NULL,
  url           text NOT NULL,
  secret        text NOT NULL,        -- shared HMAC secret, shown to the owner once
  event_types   text[] NOT NULL,      -- exact types or prefixes ending in '*', e.g. 'job.*'
  active        boolean NOT NULL DEFAULT true,
  owner_client  text NOT NULL REFERENCES api_clients(id),
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE webhook_deliveries (
  id               text PRIMARY KEY,
  subscription_id  text NOT NULL REFERENCES webhook_subscriptions(id) ON DELETE CASCADE,
  event_seq        bigint NOT NULL REFERENCES events(seq),
  status           text NOT NULL CHECK (status IN ('pending', 'delivered', 'dead')),
  attempts         integer NOT NULL DEFAULT 0,
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  last_status_code integer,
  last_error       text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  delivered_at     timestamptz,
  UNIQUE (subscription_id, event_seq)
);
CREATE INDEX webhook_deliveries_due_idx ON webhook_deliveries (next_attempt_at) WHERE status = 'pending';

-- Single-row cursor: last event seq fanned out to webhook_deliveries.
CREATE TABLE outbox_relay_state (
  id        boolean PRIMARY KEY DEFAULT true CHECK (id),
  last_seq  bigint NOT NULL DEFAULT 0
);
INSERT INTO outbox_relay_state DEFAULT VALUES;

-- ---------------------------------------------------------------------------
-- Idempotency
-- ---------------------------------------------------------------------------

CREATE TABLE idempotency_keys (
  client_id        text NOT NULL,
  key              text NOT NULL,
  method           text NOT NULL,
  path             text NOT NULL,
  request_hash     text NOT NULL,
  state            text NOT NULL CHECK (state IN ('in_progress', 'completed')),
  response_status  integer,
  response_body    jsonb,
  response_headers jsonb,
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (client_id, key)
);
CREATE INDEX idempotency_keys_created_idx ON idempotency_keys (created_at);
