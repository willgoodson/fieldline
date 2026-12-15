-- Inbound integrations can check a URL instead of waiting for messages ("pull" mode). A polling integration keeps
-- its settings (URL, interval, format, where the items are, how each item's message id and type are worked out) in
-- `poll`; the credential it sends, if any, is encrypted in `poll_auth_sealed` and never returned by the API. Each new
-- item becomes an ordinary message in integration_messages, de-duplicated by (integration, message_id) as pushed
-- messages are.
ALTER TABLE integrations
  ADD COLUMN mode             text NOT NULL DEFAULT 'push' CHECK (mode IN ('push', 'poll')),
  ADD COLUMN poll             jsonb,
  ADD COLUMN poll_auth_sealed text,
  -- When the next check is due; NULL for push integrations.
  ADD COLUMN poll_next_at     timestamptz,
  -- A check in progress holds the row until this time, so two servers never check the same integration at once.
  ADD COLUMN poll_lease_until timestamptz,
  ADD COLUMN poll_last_at     timestamptz,
  ADD COLUMN poll_last_status text CHECK (poll_last_status IN ('ok', 'failed')),
  ADD COLUMN poll_last_error  text,
  ADD COLUMN poll_last_counts jsonb,
  -- Failed checks in a row; each one doubles the wait before the next check (capped).
  ADD COLUMN poll_failures    integer NOT NULL DEFAULT 0;

CREATE INDEX integrations_poll_due_idx ON integrations (poll_next_at) WHERE mode = 'poll' AND active;
