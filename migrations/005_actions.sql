-- Set-up workflow actions: named targets that `send` and `notify` actions deliver to,
-- and an in-app notification inbox for people.

-- A target is a webhook subscription with a key. Workflows name the key; the target holds
-- the URL, secret and payload transform. It receives only what actions send to it.
ALTER TABLE webhook_subscriptions ADD COLUMN target_key text UNIQUE CHECK (target_key ~ '^[a-z][a-z0-9_-]*$');

CREATE TABLE notifications (
  id          text PRIMARY KEY,
  recipient   text NOT NULL REFERENCES api_clients(id) ON DELETE CASCADE,
  job_id      text REFERENCES jobs(id) ON DELETE CASCADE,
  message     text NOT NULL,
  urgent      boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now(),
  read_at     timestamptz
);
CREATE INDEX notifications_inbox_idx ON notifications (recipient, created_at DESC);
CREATE INDEX notifications_unread_idx ON notifications (recipient) WHERE read_at IS NULL;
