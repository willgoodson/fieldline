-- Calendar feeds: read-only iCalendar links to the bookings of a crew, a person or a department. The link holds a
-- random token; only its SHA-256 is used to look it up, and an encrypted copy lets the link be shown again for
-- copying. Revoking a feed stops its link at once; a new link is a new row.
CREATE TABLE calendar_feeds (
  id           text PRIMARY KEY,
  scope        text NOT NULL CHECK (scope IN ('crew', 'person', 'department')),
  scope_id     text NOT NULL,
  token_hash   text NOT NULL UNIQUE,
  token_sealed text NOT NULL,
  created_by   text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at   timestamptz
);
-- One live link per crew, person or department.
CREATE UNIQUE INDEX calendar_feeds_live_idx ON calendar_feeds (scope, scope_id) WHERE revoked_at IS NULL;
