-- Phase 2 (Field): crews and scheduling, form templates and submissions,
-- attachments in object storage, and offline-sync command idempotency.

-- ---------------------------------------------------------------------------
-- Crews and assignments
-- ---------------------------------------------------------------------------

CREATE TABLE crews (
  id          text PRIMARY KEY,
  key         text NOT NULL UNIQUE CHECK (key ~ '^[a-z][a-z0-9_-]*$'),
  name        text NOT NULL,
  org_id      text NOT NULL REFERENCES orgs(id),
  department  text REFERENCES departments(key),
  active      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE crew_members (
  crew_id     text NOT NULL REFERENCES crews(id) ON DELETE CASCADE,
  client_id   text NOT NULL REFERENCES api_clients(id) ON DELETE CASCADE,
  is_lead     boolean NOT NULL DEFAULT false,
  added_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (crew_id, client_id)
);
CREATE INDEX crew_members_client_idx ON crew_members (client_id);

-- A crew booked to work a job in a time window. A job can have several
-- (multi-day builds, return visits); only non-cancelled ones count as active.
CREATE TABLE assignments (
  id                 text PRIMARY KEY,
  job_id             text NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  crew_id            text NOT NULL REFERENCES crews(id),
  window_start       timestamptz NOT NULL,
  window_end         timestamptz NOT NULL,
  estimated_minutes  integer CHECK (estimated_minutes > 0),
  status             text NOT NULL CHECK (status IN ('scheduled', 'en_route', 'on_site', 'completed', 'cancelled')),
  notes              text,
  created_by         text NOT NULL,
  version            integer NOT NULL DEFAULT 1,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (window_end > window_start)
);
CREATE INDEX assignments_job_idx ON assignments (job_id);
CREATE INDEX assignments_crew_window_idx ON assignments (crew_id, window_start) WHERE status <> 'cancelled';
CREATE INDEX assignments_window_idx ON assignments USING gist (tstzrange(window_start, window_end)) WHERE status <> 'cancelled';

-- ---------------------------------------------------------------------------
-- Forms
-- ---------------------------------------------------------------------------

-- Each key has immutable versions; a submission records the exact version it used.
CREATE TABLE form_templates (
  id           text PRIMARY KEY,
  key          text NOT NULL CHECK (key ~ '^[a-z][a-z0-9_]*$'),
  version      integer NOT NULL CHECK (version > 0),
  name         text NOT NULL,
  description  text,
  job_types    text[] NOT NULL DEFAULT '{}',   -- empty = usable on any job type
  schema       jsonb NOT NULL,                  -- JSON Schema for the submitted data
  ui           jsonb NOT NULL DEFAULT '{}',     -- rendering hints for web/mobile clients
  active       boolean NOT NULL DEFAULT true,
  created_by   text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (key, version)
);

CREATE TABLE form_submissions (
  id                    text PRIMARY KEY,
  job_id                text NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  template_id           text NOT NULL REFERENCES form_templates(id),
  template_key          text NOT NULL,
  template_version      integer NOT NULL,
  data                  jsonb NOT NULL,
  stage                 text NOT NULL,          -- job stage when submitted
  location              geometry(Point, 4326),  -- where it was filled in, if the device knew
  captured_at           timestamptz,            -- device clock (may be offline)
  submitted_by          text NOT NULL,
  submitted_at          timestamptz NOT NULL DEFAULT now(),
  client_submission_id  text,                   -- de-duplicates offline replays
  UNIQUE (submitted_by, client_submission_id)
);
CREATE INDEX form_submissions_job_idx ON form_submissions (job_id, template_key);

-- ---------------------------------------------------------------------------
-- Attachments (bytes live in S3-compatible storage; metadata here)
-- ---------------------------------------------------------------------------

CREATE TABLE attachments (
  id                  text PRIMARY KEY,
  job_id              text NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  kind                text NOT NULL CHECK (kind IN ('photo', 'document', 'redline', 'as_built', 'signature', 'other')),
  filename            text NOT NULL,
  content_type        text NOT NULL,
  size_bytes          bigint NOT NULL CHECK (size_bytes > 0),
  storage_key         text NOT NULL UNIQUE,
  status              text NOT NULL CHECK (status IN ('pending', 'stored', 'deleted')),
  tags                text[] NOT NULL DEFAULT '{}',
  caption             text,
  location            geometry(Point, 4326),
  captured_at         timestamptz,
  stage               text NOT NULL,           -- job stage when the upload started
  form_submission_id  text REFERENCES form_submissions(id),
  uploaded_by         text NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  stored_at           timestamptz,
  deleted_at          timestamptz,
  deleted_by          text
);
CREATE INDEX attachments_job_idx ON attachments (job_id) WHERE status = 'stored';
CREATE INDEX attachments_pending_idx ON attachments (created_at) WHERE status = 'pending';

-- ---------------------------------------------------------------------------
-- Offline sync: each queued device command is applied at most once.
-- ---------------------------------------------------------------------------

CREATE TABLE sync_commands (
  client_id    text NOT NULL,
  command_id   text NOT NULL,
  type         text NOT NULL,
  job_id       text,
  result       jsonb NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (client_id, command_id)
);
