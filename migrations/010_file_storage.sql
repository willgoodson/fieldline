-- Pluggable file storage: which back-end holds each attachment, and the admin-editable storage settings.

-- Attachments made before this migration were all in S3-compatible storage.
ALTER TABLE attachments ADD COLUMN storage_backend text NOT NULL DEFAULT 's3';
ALTER TABLE attachments ALTER COLUMN storage_backend DROP DEFAULT;

-- One row. `configs` holds each back-end's settings by name (local, s3, ftp); credentials inside are encrypted
-- ("enc:v1:...") with a key derived from the server's token secret. `version` changes on every save so other
-- server processes notice and reload.
CREATE TABLE file_storage_settings (
  id         smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  active     text NOT NULL CHECK (active IN ('local', 's3', 'ftp')),
  configs    jsonb NOT NULL DEFAULT '{}'::jsonb,
  version    integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text
);
