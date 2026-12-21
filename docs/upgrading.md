# Upgrading from the "Field JMS" names

The project used to be called Field JMS. Everything now says Fieldline. Existing data is kept; this note lists what
changed and the one-time steps for an existing local install.

## Checklist

1. Receivers that check the webhook or export `source` must accept `/fieldline` (was `/field-jms`).
2. Rename the `JMS_*` variables in `.env` to `FIELDLINE_*`. The old names still work and log a warning.
3. Local install only: replace the old containers and, optionally, rename the database user and databases. See [Local database and containers](#local-database-and-containers-one-time-optional).
4. Browsers: nothing to do. Saved settings and queued field work move on first load.

## Breaking changes

- **CloudEvents `source`** of webhook deliveries and `GET /events` exports changed from `/field-jms` to `/fieldline`.
  Event `type` strings are unchanged. A receiver that filters on `source` must accept the new value.
- The webhook `user-agent` is now `fieldline-webhooks/1` (was `field-jms-webhooks/1`), and the HTTP Basic realm is
  `fieldline`.
- Problem `type` URLs now start with `https://fieldline.dev/problems/` (was `https://field-jms.dev/problems/`).
- The sign-in-code grant is `urn:fieldline:sign-in-code`. The old `urn:field-jms:sign-in-code` is still accepted.
- Access tokens now carry `iss: fieldline`. Tokens issued before the upgrade (`field-jms`) are still accepted until they expire.

## Inbound integrations are configurable

Inbound integrations no longer run hard-coded adapters. Each one has a mapping that says what each message type does,
edited on `/ops/` and checked when saved (see [Inbound integrations](wiki/integrations.md)). The BSS, 811 one-call and
GIS adapters are now templates that fill in such a mapping and do what the adapters did.

- **Migration `011_configurable_integrations.sql`** (runs on start) turns each `bss`, `onecall` and `gis` integration
  into a mapping from its template, with the integration's old config laid over the template's settings. Keys,
  secrets, inbound URLs, message types and the message log are unchanged. Nothing to do.
- **API**: `GET /integrations` now shows `adapter: "generic"` and the whole mapping as `config`, with `config.preset`
  naming the template it came from. `PUT /integrations/{key}` still accepts `adapter: "bss"`, `"onecall"` or `"gis"`:
  a `config` without `messages` is treated as settings laid over that template, as before. An invalid mapping answers
  422 `invalid_config` with `details.problems`. New: `GET /integrations/presets`, `GET /integrations/operations` and
  `POST /integrations/{key}/dry-run`. `GET /integrations/adapters` is kept for older clients.
- **Expected fields are checked first.** A message that lacks a required field now fails before anything else runs.
  For example, a BSS order of a type that is not field work but without an `address` used to be ignored and now fails
  with `data.address is required`.
- **Error texts** of failed messages changed. They now name the field (`data.responses is required`) and carry
  `details.step`. Mapping errors use the code `mapping_failed`. Ignore reasons are the same as before.

## Outbound credentials and presets

- **Migration `014_outbound_credentials.sql`** (runs on start) adds `auth` and `auth_sealed` to webhook
  subscriptions. On start, an `Authorization` header kept in plain text in a template's `headers` is moved into the
  new encrypted credentials. Nothing to do; those webhooks keep sending the same header.
- **Templates refuse `Authorization` in `headers`** (400 `invalid_template`). Send it as `auth` instead (see
  [Store credentials for an API](wiki/operations.md#store-credentials-for-an-api)).
- **Presets**: `zapier`, `make` and `n8n` are merged into `automation`, and `json` moved to the `developer` category.
  Presets are copied into a subscription when picked, so saved webhooks are unchanged. New: `mattermost`,
  `pagerduty`, `opsgenie`, `twilio-sms`, `ntfy` and `rest`. Presets now carry `url` and `credentials`.

## Outbound network safety

Webhooks, action targets, URL checks of inbound integrations, the mail server and S3/FTP storage now refuse to
connect to link-local addresses (including cloud metadata at 169.254.169.254 and `fd00:ec2::254`), "this network",
multicast and reserved ranges. See [Outbound network safety](wiki/operations.md#outbound-network-safety).

- **Nothing to do for most installs.** Loopback and private networks are still allowed by default.
- A saved destination in a refused range now fails each delivery or check with `Blocked: …` in words. Saving a URL or
  mail server whose host is such an IP literal answers 422 (`blocked_url`, `blocked_host`).
- New settings: `FIELDLINE_OUTBOUND_PRIVATE=block` also refuses loopback and private networks, and
  `FIELDLINE_OUTBOUND_ALLOW` lists the hosts and networks that stay reachable then.
- URL checks of inbound integrations follow at most 3 redirects (was 5).
- **Inbound integrations that check a URL refuse pushed messages.** `POST /integrations/{key}/inbound` to an
  integration in `poll` mode now answers 409 `integration_polls` (it used to run the message). Switch the integration
  to push mode if a system still sends to it.

## From 0.2.0 to 1.0.0

No migration runs and no setting must change. Two things to know:

- **Failed client ID and secret sign-ins are rate limited.** After 30 failures from one address in 15 minutes, every `client_credentials` request from that address gets `429` until the window ends. Check that no integration retries with a wrong secret in a loop.
- **Behind a reverse proxy**, set `FIELDLINE_TRUSTED_PROXIES` to the proxy's address so sign-in limits count each user's address. See [Installation](wiki/installation.md#8-run-behind-a-reverse-proxy).

## Environment variables

`JMS_*` is now `FIELDLINE_*` (`FIELDLINE_PORT`, `_HOST`, `_TOKEN_SECRET`, `_TOKEN_TTL_SECONDS`, `_REFRESH_TTL_DAYS`,
`_RUN_WORKERS`, `_TEST_HOOKS`). The server still reads the old names when the new one is not set, and logs one
deprecation warning per old name at start. Rename them in your `.env` when convenient.

## Browser data (automatic)

On first load the pages copy `jms.*` localStorage keys to `fieldline.*`, copy the field app's `jms-field` IndexedDB
(queued photos) to `fieldline-field`, and remove the old ones. People stay signed in and queued offline work is kept.
The service worker deletes the old `jms-field-shell-*` caches. Nothing to do.

## Local database and containers (one time, optional)

New installs get the Postgres user, database and password `fieldline` / `fieldline` / `fieldline_dev_password`, test
databases `fieldline_test`, `fieldline_test_1`..`6`, and the object-store identity `fieldline`. An existing install can
keep working as it is: an explicitly set `DATABASE_URL` is used as written, and the data volumes keep their names
(`jms-pgdata`, `jms-objects`) so the data is found again. Only the container names changed, so replace the old ones first:

```bash
podman stop jms-postgres jms-storage && podman rm jms-postgres jms-storage
npm run db:up
```

To also rename the user and databases, stop `npm run serve` and run this once afterwards (the old password works until then). It adds a
temporary superuser because a role cannot rename itself, closes open connections and removes the helper again:

```bash
podman exec -i fieldline-postgres psql -U jms -d postgres -v ON_ERROR_STOP=1 -c "CREATE ROLE upgrade_tmp SUPERUSER LOGIN"
podman exec -i fieldline-postgres psql -U upgrade_tmp -d postgres -v ON_ERROR_STOP=1 <<'SQL'
SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname LIKE 'jms%' AND pid <> pg_backend_pid();
DO $$
DECLARE d text;
BEGIN
  FOR d IN SELECT datname FROM pg_database WHERE datname = 'jms' OR datname LIKE 'jms\_test%' LOOP
    EXECUTE format('ALTER DATABASE %I RENAME TO %I', d, 'fieldline' || substr(d, 4));
  END LOOP;
END $$;
ALTER ROLE jms RENAME TO fieldline;
ALTER ROLE fieldline PASSWORD 'fieldline_dev_password';
SQL
podman exec -i fieldline-postgres psql -U fieldline -d postgres -c "DROP ROLE upgrade_tmp"
```

Then change `DATABASE_URL` and `TEST_DATABASE_URL` in `.env` to
`postgres://fieldline:fieldline_dev_password@127.0.0.1:57010/fieldline` (and `.../fieldline_test`).

The dev object store now has the identity `fieldline` / `fieldline_dev_storage_password` (`scripts/storage/s3.json`).
Stored objects and bucket names are unaffected, but if `.env` has `S3_ACCESS_KEY_ID=jms`, or File storage in /ops/ was
set up with it, switch the key and secret to the new pair.
