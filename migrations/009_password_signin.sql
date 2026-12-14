-- Sign-in with a login name and password, and first-run setup.
-- People may have a login name and a scrypt password hash next to their client secret. Service clients keep using the
-- client ID and secret only. Login names are stored lower-case and are unique.
ALTER TABLE api_clients ADD COLUMN login_name text;
ALTER TABLE api_clients ADD COLUMN password_hash text;
CREATE UNIQUE INDEX api_clients_login_name_key ON api_clients (login_name) WHERE login_name IS NOT NULL;

ALTER TABLE auth_sessions DROP CONSTRAINT auth_sessions_auth_method_check;
ALTER TABLE auth_sessions ADD CONSTRAINT auth_sessions_auth_method_check
  CHECK (auth_method IN ('client_credentials', 'sign_in_code', 'password', 'oidc'));
