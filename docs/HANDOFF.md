# Handover notes

For whoever maintains Fieldline next. Checked against the repository on 2026-12-21. This page says where things are, what was
decided and what is not finished. The [user guide](wiki/README.md) and [Design](DESIGN.md) describe the product itself.

## What Fieldline is

Fieldline is the system of record for field jobs at a fiber utility: installs, construction, splicing, locates and repairs.
It follows each job from dispatch, through the crew in the field, to billing, and keeps an audit trail of every change.
It is one Go binary that serves the API, the browser pages and the background workers, on PostgreSQL with PostGIS.
Job types, workflows and forms are configured in the browser, and other systems connect through the API, signed webhooks and inbound integrations.

## Run it locally

Start with [Getting started](wiki/getting-started.md) and the Quick start in the [README](../README.md). They cover the
install, `.env`, the database and the first admin account.

Run these from the repository root. CI (`.github/workflows/ci.yml`) runs the same checks against PostGIS 17.

| Check | Command | Notes |
|---|---|---|
| Go vet | `go vet ./...` | |
| Go unit tests | `go test ./...` | |
| Root typecheck | `npm run typecheck` | `tsc --noEmit`. Covers `scripts/`, `test/` and `vitest.config.ts`. |
| Frontend typecheck | `npm run fe:typecheck` | Needs `npm run fe:install` first. |
| Build the binary | `npm run go:build` | Builds the pages, embeds them, writes `bin/fieldline`. The API suite needs it. |
| Contract types | `npm run fe:types`, then `git diff --exit-code -- frontend/src/shared/api-types.ts` | CI fails if the generated types differ from the commit. |
| API suite | `TEST_DATABASE_URL=postgres://fieldline:fieldline_dev_password@127.0.0.1:57010/fieldline_test npx vitest run` | Needs `npm run db:up` and a fresh `bin/fieldline`. |

- **vitest does not load `.env`.** `vitest.config.ts` reads `TEST_DATABASE_URL` from the shell and falls back to the dev
  database on port 57010, database `fieldline_test`. Set the variable yourself if your test database is elsewhere.
  `npm test` runs the same suite.
- The suite runs one file at a time (`fileParallelism: false`) against one test database. Don't run two copies at once
  against the same database.
- All ports for local servers and tests must be between 57000 and 57500.
- Files in the suite go to local disk unless `TEST_STORAGE=s3` is set. The S3 mode is not run in CI (see Known gaps).
- After you edit `openapi/openapi.json`, run `npm run openapi:export` (it normalises the layout, then regenerates the
  frontend types), and commit the result.

## Repo map

| Path | What it is |
|---|---|
| `cmd/fieldline` | The binary. Subcommands `serve`, `migrate`, `seed` and `client`. The npm scripts call them through `scripts/fieldline.mjs`. |
| `internal/` | Go packages, one per module. See the list below. |
| `frontend/src/pages/` | One folder per page, served at `/<name>/`: `admin` (workflows, forms, sign-in codes), `board` (dispatch), `docs` (API browser), `ops` (SLA, integrations, webhooks, action targets, email, file storage), `people` (people, crews, directory), `portal` (field app), `signin`, `welcome` (first run), `workorders` (jobs, CSV import, work orders). |
| `migrations/` | SQL migrations `001` to `015`, applied when the server starts. `embed.go` embeds them in the binary. A new migration takes the next number. |
| `openapi/openapi.json` | The API contract, edited by hand. The server loads it to check requests, serves it at `/openapi.json`, and the API browser shows it. |
| `test/` | Black-box vitest suites. Each file starts `bin/fieldline` and calls the HTTP API. `helpers.ts` starts the servers, `seed.ts` seeds data, `fake-smtp.ts` is an in-process mail server. |
| `.claude/skills/frontend-ui-ux` | The UI rules (`SKILL.md`, references, scripts). Read it before any frontend change: layout, components, copy, states, contrast. |
| `.github/workflows/ci.yml` | CI: a `security` job (govulncheck, npm audit) and a `test` job (contract check, typechecks, vet and tests, build, API suite on PostGIS 17). |
| `.github/dependabot.yml` | Dependency updates for Go, npm and Actions. |
| `docs/` | The user guide (`wiki/`), `DESIGN.md`, `upgrading.md` and this file. |
| `scripts/` | `fieldline.mjs` (npm entry point), `export-openapi.mjs`, `db-init/` (creates the test database), `storage/s3.json` (dev object store identity). |
| `.env.example` | Every setting, with its default. |
| `CHANGELOG.md` | Release notes, in Keep a Changelog style. |

### internal packages

- `actions`: action targets, the named destinations that workflow `send` and `notify` steps deliver to.
- `admin`: organization, department, job type and workflow configuration routes.
- `alerts`: the audience rule for notify actions and job notes, and the notifications inbox rows.
- `app`: the dependencies every module shares. `server` wires them together.
- `attachments`: uploads, completion checks, soft deletes, and the attachments that guards count as evidence.
- `auth`: API clients, access tokens, sign-in sessions and codes, and the OAuth2 token endpoint.
- `calendar`: read-only iCalendar feeds of bookings, behind revocable links.
- `comments`: job notes and the notifications inbox.
- `config`: loads settings from environment variables.
- `db`: the Postgres pool, the transaction helper, advisory locks and the migration runner.
- `email`: plain-text email through the SMTP settings in Ops, for `mailto:` targets.
- `events`: the event log. Events are written in the same transaction as the change; also the `GET /events` feed.
- `forms`: form templates (immutable versions) and submissions checked against their JSON Schema.
- `geocode`: address suggestions (US Census, Photon, Nominatim), with limits and an in-memory cache.
- `httpx`: shared HTTP helpers: errors, ETags, idempotency keys, JSON and value coercion.
- `ids`: prefixed, time-sortable identifiers.
- `integrations`: inbound integrations: the mapping engine, templates, polling, the message log and replay.
- `jobs`: the job repository and service: create, update, transitions with guards, holds, tasks, external refs, CSV import.
- `mergepatch`: RFC 7396 JSON Merge Patch.
- `netguard`: the outbound address policy (always-refused ranges, the private-network setting).
- `projects`: job dependencies and the rollup over a parent job's children.
- `reports`: SLA reports, breach checks and the warehouse export.
- `scheduling`: crews, bookings, the dispatch board, route ordering and the field user's work view.
- `secrets`: scrypt hashes for client secrets, AES-GCM sealing, derived keys and digests.
- `seed`: the fiber starter configuration (`seed/fiber.json`).
- `server`: wires the modules into one HTTP handler.
- `setup`: first-run setup: the organization and the first admin.
- `sla`: the SLA clock. One row per stint in a stage; holds pause it.
- `storage`: attachment bytes on local disk, S3-compatible storage or FTP/FTPS, and the manager that picks the active one.
- `sync`: offline sync for the field app: pulls a crew's jobs and applies queued commands once each.
- `testhooks`: `/_test` endpoints, enabled only with `FIELDLINE_TEST_HOOKS=1`.
- `transforms`: outbound payload transforms, the presets (`presets.json`) and the mapping expression language.
- `usage`: time and material entries, and their review and approval.
- `web`: serves the built pages, embedded from `internal/web/dist`.
- `webhooks`: outbound subscriptions, signed deliveries, the delivery workers, test sends and the history.
- `workers`: the background loops: outbox relay, webhook delivery, SLA tick, cleanup.
- `workflow`: workflow definitions and versions, the guard engine, and publish, retire and restore.

## Decisions

- **Failed polled messages are not retried automatically.** The poller treats any message id already in the log as seen,
  failed rows included (`seenIDs` in `internal/integrations/poll.go`). A failed item is replayed by hand, with **Replay**
  or **Replay all failed…**, after the cause is fixed. Why: a replay runs the same mapping on the same data, so a retry
  without a fix fails again.
- **A webhook saved with a link-local or metadata IP-literal URL can't be edited until its URL is changed.** Every save
  checks the URL that will be used. When a request doesn't send a new URL, the stored one is checked
  (`internal/webhooks/routes.go`), so edits fail with `422 blocked_url`. Why: a stored address gets no exemption from the outbound rules.
- **Outbound requests to private and loopback addresses are allowed by default.** `FIELDLINE_OUTBOUND_PRIVATE=block`
  refuses them, and `FIELDLINE_OUTBOUND_ALLOW` lists exceptions. Link-local and cloud metadata addresses are always
  refused, and the allow list can't open them. Why: self-hosted installs often reach systems on their own network, and
  metadata services hand out cloud credentials.
- **The event log is append-only.** The trigger `events_no_update` (migration 001) refuses every `UPDATE` and `DELETE`.
  Why: the audit trail and the change feed depend on it.
- **CSV import matches by job number or external ref, and a job number never creates a job.** A row whose number matches
  no job is rejected (`invalid_row`, "there is no job …"). A row with an external ref and no number creates the job if the
  ref is new. Why: Fieldline assigns job numbers, so a file can't know one in advance.
- **Cancelling a job cancels its unstarted bookings.** Bookings that are `scheduled` or `en_route` become `cancelled`. A
  crew that is `on_site` is left alone, and closes the visit itself (the `jobs.OnCancelled` hook in `internal/scheduling`).
  Why: a cancelled job should leave the crew calendar, the board and the calendar feeds.
- **People have no email field.** Email goes only to `mailto:` addresses on webhook subscriptions and action targets, set up
  once by an admin. No reason for this is recorded in the repository.

## Known gaps

- **Provider presets were not tested against the real services:** PagerDuty, Opsgenie, Twilio SMS, ntfy and Mattermost.
  Opsgenie's end of life has been announced. Use **Send test event** before relying on any of them.
- **Address lookup (geocoding) was not tested live.** The three services are used as documented in
  [Operations](wiki/operations.md#address-lookup).
- **The event log and the integration message log grow without limit.** Nothing deletes from them. See
  [Data growth](wiki/operations.md#data-growth) for the size check and the careful way to archive.
- **The S3 storage test mode (`TEST_STORAGE=s3`) is not run in CI.** CI runs the local-disk mode only.
- **With `HTTPS_PROXY` set, the proxy resolves host names itself.** Fieldline's address checks apply to what it resolves,
  so the proxy has to apply its own rules. See [Outbound network safety](wiki/operations.md#outbound-network-safety).
- **Inbound integration and webhook signing secrets are now encrypted** with the token secret. Changing
  `FIELDLINE_TOKEN_SECRET` makes them unreadable until rotated or recreated. See [The token secret](wiki/operations.md#the-token-secret).
- **The version is not bumped yet.** `package.json` still says `0.1.0`, while `CHANGELOG.md` has a `0.2.0` entry.

## Ideas for later

- A customer status or appointment link: a public page that shows a job's status and booked window, with no sign-in.
- A scheduled CSV export to S3 or FTP.
- Email-to-job: create or update a job from an inbound email.
- Two-way calendar sync. Calendar feeds are read-only today.
- An audit-log viewer on top of the event log.

[Integrations roadmap](wiki/integrations-roadmap.md) and the "Not built" list in [Design](DESIGN.md) hold the other open items.

## Before a release

1. Bump `version` in `package.json`, and move the `Unreleased` notes in `CHANGELOG.md` under a dated heading.
2. Run the checks in the table above. `npm run fe:types` must leave no diff.
3. Read the [upgrading](upgrading.md) notes for anything that changes existing installs.
