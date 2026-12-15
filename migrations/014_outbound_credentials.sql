-- Secret credentials for outbound HTTP (webhook subscriptions and action targets): a bearer token, HTTP Basic user and
-- password, an API key header, or a secret the payload template reads as {{ secret }}. auth_sealed is the credential
-- encrypted with a key derived from the server's token secret; auth is what the API shows of it (type, header name,
-- at most the last 4 characters), never the secret. Plain-text template headers stay for non-secret headers.
ALTER TABLE webhook_subscriptions ADD COLUMN auth jsonb;
ALTER TABLE webhook_subscriptions ADD COLUMN auth_sealed text;
ALTER TABLE webhook_subscriptions ADD CONSTRAINT webhook_subscriptions_auth_pair CHECK ((auth IS NULL) = (auth_sealed IS NULL));
