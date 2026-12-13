-- Job notes: a human conversation on each job (handoffs between crews, office <-> field).
-- Author name and role are snapshots, so a note reads the same after the person changes or leaves.
-- Notes are never removed: a delete sets deleted_at and the body stays for the audit trail.

CREATE TABLE job_comments (
  id                 text PRIMARY KEY,
  job_id             text NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  author_client_id   text NOT NULL,
  author_name        text NOT NULL,
  author_role        text NOT NULL,
  body               text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 5000),
  -- 'office' notes are never shown to technicians or contractors.
  visibility         text NOT NULL DEFAULT 'everyone' CHECK (visibility IN ('everyone', 'office')),
  attachment_ids     text[] NOT NULL DEFAULT '{}',
  -- Device-generated id, so a note posted twice (retry, offline replay) is stored once.
  client_comment_id  text,
  -- Earlier bodies, oldest first: [{ "body": ..., "replacedAt": ... }].
  edit_history       jsonb NOT NULL DEFAULT '[]',
  created_at         timestamptz NOT NULL DEFAULT now(),
  edited_at          timestamptz,
  deleted_at         timestamptz,
  deleted_by         text
);

CREATE UNIQUE INDEX job_comments_client_comment_uq ON job_comments (author_client_id, client_comment_id) WHERE client_comment_id IS NOT NULL;
CREATE INDEX job_comments_job_idx ON job_comments (job_id, id);
