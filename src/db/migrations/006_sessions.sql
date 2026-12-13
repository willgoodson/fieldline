-- Person sign-in that lasts a shift: refresh-token sessions per device, and one-time sign-in codes.
-- Only hashes of refresh tokens and codes are stored.

-- One row per refresh token. Refreshing rotates the token: the old row gets `replaced_by` and a new row joins the
-- same family. A family is one signed-in device; its id is the session id the API shows and access tokens carry
-- (`sid`). Presenting a token that was already replaced revokes the whole family (it was copied).
-- `auth_method` and `idp_subject` let OIDC sign-ins (auth_method = 'oidc', idp_subject = the IdP's `iss|sub`) share
-- this table later: the refresh and device handling stays the same, only how the first row is created differs.
CREATE TABLE auth_sessions (
  id             text PRIMARY KEY,
  client_id      text NOT NULL REFERENCES api_clients(id) ON DELETE CASCADE,
  family_id      text NOT NULL,
  refresh_hash   text NOT NULL UNIQUE,
  device_label   text,
  auth_method    text NOT NULL CHECK (auth_method IN ('client_credentials', 'sign_in_code', 'oidc')),
  idp_subject    text,
  scope          text[],            -- scopes asked for at sign-in (NULL = all the client has); re-checked against the client on refresh
  created_at     timestamptz NOT NULL DEFAULT now(),
  last_used_at   timestamptz,
  expires_at     timestamptz NOT NULL,
  revoked_at     timestamptz,
  revoke_reason  text,
  replaced_by    text REFERENCES auth_sessions(id)
);
CREATE INDEX auth_sessions_family_idx ON auth_sessions (family_id);
CREATE INDEX auth_sessions_live_idx ON auth_sessions (client_id) WHERE revoked_at IS NULL AND replaced_by IS NULL;

-- One-time codes an admin hands a person ("K7QF-M2XR"). `lookup_hash` hashes the first half so a wrong guess at a
-- real code can be counted against it; `code_hash` hashes the whole code.
CREATE TABLE sign_in_codes (
  id           text PRIMARY KEY,
  lookup_hash  text NOT NULL,
  code_hash    text NOT NULL,
  client_id    text NOT NULL REFERENCES api_clients(id) ON DELETE CASCADE,
  created_by   text REFERENCES api_clients(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  used_at      timestamptz,
  attempts     integer NOT NULL DEFAULT 0
);
CREATE INDEX sign_in_codes_lookup_idx ON sign_in_codes (lookup_hash) WHERE used_at IS NULL;
CREATE INDEX sign_in_codes_client_idx ON sign_in_codes (client_id) WHERE used_at IS NULL;
