-- Phase 4: SLA tracking, integrations, outbound payload transforms.

-- ---------------------------------------------------------------------------
-- SLA: one row per stint in a stage. Holds pause the clock.
-- ---------------------------------------------------------------------------

ALTER TABLE jobs ADD COLUMN sla_paused_at timestamptz;

CREATE TABLE job_stage_history (
  id                   bigserial PRIMARY KEY,
  job_id               text NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  workflow_id          text NOT NULL REFERENCES workflows(id),
  stage                text NOT NULL,
  category             text NOT NULL,
  department           text,
  entered_at           timestamptz NOT NULL,
  exited_at            timestamptz,
  entered_by           text,               -- transition key; null for creation or backfill
  exited_by            text,
  sla_due_at           timestamptz,        -- current due time, pushed out by holds
  paused_seconds       integer NOT NULL DEFAULT 0,
  breached             boolean,            -- set when the stint ends; null while open
  breach_notified_at   timestamptz
);
CREATE INDEX job_stage_history_job_idx ON job_stage_history (job_id, entered_at);
CREATE UNIQUE INDEX job_stage_history_open_idx ON job_stage_history (job_id) WHERE exited_at IS NULL;
CREATE INDEX job_stage_history_exited_idx ON job_stage_history (exited_at) WHERE exited_at IS NOT NULL;
CREATE INDEX job_stage_history_due_idx ON job_stage_history (sla_due_at) WHERE exited_at IS NULL AND breach_notified_at IS NULL;

-- Backfill from the event log: every job.created and job.stage_changed starts a stint.
INSERT INTO job_stage_history (job_id, workflow_id, stage, category, department, entered_at, exited_at, entered_by, exited_by, sla_due_at, breached)
SELECT s.job_id, j.workflow_id, s.stage, s.category, s.department, s.entered_at, s.exited_at, s.entered_by, s.exited_by, s.sla_due_at,
       CASE WHEN s.exited_at IS NULL THEN NULL WHEN s.sla_due_at IS NULL THEN false ELSE s.exited_at > s.sla_due_at END
FROM (
  SELECT e.job_id,
         e.data #>> '{job,stage,key}' AS stage,
         e.data #>> '{job,stage,category}' AS category,
         e.data #>> '{job,stage,department}' AS department,
         e.occurred_at AS entered_at,
         lead(e.occurred_at) OVER w AS exited_at,
         CASE WHEN e.type = 'job.stage_changed' THEN e.data ->> 'transition' END AS entered_by,
         lead(e.data ->> 'transition') OVER w AS exited_by,
         (e.data #>> '{job,stage,slaDueAt}')::timestamptz AS sla_due_at
  FROM events e
  WHERE e.type IN ('job.created', 'job.stage_changed') AND e.job_id IS NOT NULL
  WINDOW w AS (PARTITION BY e.job_id ORDER BY e.seq)
) s JOIN jobs j ON j.id = s.job_id;

-- The current stint of each job stays open (exited_at NULL), terminal stages included.

-- ---------------------------------------------------------------------------
-- Integrations
-- ---------------------------------------------------------------------------

-- One row per connected external system. Inbound messages are verified with
-- `inbound_secret` (Standard Webhooks) and applied as `client_id`, an ordinary
-- API client, so adapters have no more power than any other integration.
CREATE TABLE integrations (
  key             text PRIMARY KEY CHECK (key ~ '^[a-z][a-z0-9_-]*$'),
  adapter         text NOT NULL,          -- bss, onecall, gis, ...
  name            text NOT NULL,
  client_id       text NOT NULL REFERENCES api_clients(id),
  inbound_secret  text NOT NULL,
  config          jsonb NOT NULL DEFAULT '{}',
  active          boolean NOT NULL DEFAULT true,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

-- Every inbound message, kept for audit, de-duplication and replay.
CREATE TABLE integration_messages (
  id              text PRIMARY KEY,
  integration     text NOT NULL REFERENCES integrations(key),
  message_id      text NOT NULL,            -- the sender's webhook-id
  type            text,
  payload         jsonb NOT NULL,
  status          text NOT NULL CHECK (status IN ('processed', 'ignored', 'failed')),
  attempts        integer NOT NULL DEFAULT 1,
  job_id          text REFERENCES jobs(id),
  result          jsonb,
  error           jsonb,
  received_at     timestamptz NOT NULL DEFAULT now(),
  processed_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (integration, message_id)
);
CREATE INDEX integration_messages_status_idx ON integration_messages (integration, status, received_at DESC);

-- Outbound: a subscription can reshape each event for a specific receiver
-- (billing system, 811 provider) instead of sending the CloudEvent as is.
ALTER TABLE webhook_subscriptions ADD COLUMN transform text;
ALTER TABLE webhook_subscriptions ADD COLUMN transform_config jsonb NOT NULL DEFAULT '{}';
-- A transform may decide an event is not for its receiver.
ALTER TABLE webhook_deliveries DROP CONSTRAINT webhook_deliveries_status_check;
ALTER TABLE webhook_deliveries ADD CONSTRAINT webhook_deliveries_status_check CHECK (status IN ('pending', 'delivered', 'dead', 'skipped'));
