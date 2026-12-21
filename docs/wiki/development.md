# Development

Development is how to work on Fieldline's code: the repository map, the checks to run before a change, the test suites, CI, and the steps for changing the API and the database.

Run every command from the repository root. Local servers and tests must use ports between 57000 and 57500.

## Requirements

Go 1.27 or newer (`go.mod`), Node.js 22.9 or newer, podman-compose for the development database, and Playwright's Chromium for the UI smoke test. [Installation](installation.md#requirements) has the production list.

```bash
npm install            # root tooling
npm run fe:install     # frontend dependencies
cp .env.example .env   # only for running the server locally
npm run db:up          # PostgreSQL + PostGIS on 57010, object store on 57020
npm run go:build       # builds the pages and bin/fieldline
```

## Repository map

| Path | What it is |
|---|---|
| `cmd/fieldline` | The binary. Subcommands `serve`, `migrate`, `seed` and `client create`. The npm scripts reach them through `scripts/fieldline.mjs`. |
| `internal/` | Go packages, one per module. See the list below. |
| `frontend/src/pages/` | One folder per page, served at `/<name>/`: `admin` (workflows, forms, sign-in codes), `board` (dispatch), `docs` (API browser), `ops` (SLA, integrations, webhooks, action targets, email, file storage), `people` (people, crews, directory), `portal` (field app), `signin`, `welcome` (first run), `workorders` (jobs, CSV import, work orders). |
| `frontend/src/shared/` | Shared code: components, styles, the API client, and the generated `api-types.ts`. |
| `migrations/` | SQL migrations `001` to `015`, applied when the server starts. `embed.go` embeds them in the binary. A new migration takes the next number. |
| `openapi/openapi.json` | The API contract, edited by hand. The server loads it to check requests, serves it at `/openapi.json`, and the API browser shows it. |
| `seed/` | `fiber.json`, the starter set, and `embed.go`. |
| `test/` | Black-box vitest suites. Each file starts `bin/fieldline` and calls the HTTP API. `helpers.ts` starts the servers, `seed.ts` seeds data, `fake-smtp.ts` is an in-process mail server, `workflow-harness.ts` drives workflows. |
| `scripts/` | `fieldline.mjs` (npm entry point), `export-openapi.mjs`, `db-init/01-test-db.sql` (creates the test databases), `storage/s3.json` (dev object store identity), `lib/signing.ts` (a receiver-side webhook signature check for the tests). |
| `tools/ftps-dev` | A local FTPS server for trying FTP file storage by hand. Not for production. |
| `.claude/skills/frontend-ui-ux` | The UI rules, with `references/` and two scripts (`shoot.mjs` screenshots pages, `contrast.mjs` checks WCAG contrast). |
| `.github/workflows/ci.yml`, `.github/dependabot.yml` | CI and dependency updates. See [CI](#ci). |
| `docs/` | This wiki (`docs/wiki/`), `DESIGN.md` and `upgrading.md`. |
| `compose.yaml` | The development PostgreSQL + PostGIS and the SeaweedFS object store. |
| `.env.example` | Every setting, with its default. See [Configuration](configuration.md). |
| `CHANGELOG.md` | Release notes, in Keep a Changelog style. See [Releases and versioning](releases-and-versioning.md). |

### internal packages

- `actions`: action targets, the named destinations that workflow `send` and `notify` steps deliver to.
- `admin`: organization, department, job type and workflow configuration routes.
- `alerts`: the audience rule for notify actions and job notes, and the notifications inbox rows.
- `app`: the dependencies every module shares. `server` wires them together.
- `attachments`: uploads, completion checks, soft deletes, and the attachments that guards count as evidence.
- `auth`: API clients, access tokens, sign-in sessions and codes, passwords, and the OAuth2 token endpoint.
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
- `integrations`: inbound integrations: the mapping engine, templates (`presets/`), polling, the message log and replay.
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
- `usage`: time and materials entries, and their review and approval.
- `web`: serves the built pages, embedded from `internal/web/dist`.
- `webhooks`: outbound subscriptions, signed deliveries, the delivery workers, test sends and the history.
- `workers`: the background loops: outbox relay, webhook delivery, SLA tick, cleanup.
- `workflow`: workflow definitions and versions, the guard engine, and publish, retire and restore.

## Checks before a change

Run these from the repository root. CI runs the same checks.

| Check | Command | Notes |
|---|---|---|
| Go vet | `go vet ./...` | |
| Go unit tests | `go test ./...` | Fast. Run them while you work. |
| Root typecheck | `npm run typecheck` | `tsc --noEmit`. Covers `scripts/`, `test/` and `vitest.config.ts`. |
| Frontend typecheck | `npm run fe:typecheck` | Needs `npm run fe:install` first. `vue-tsc` over `frontend/`. |
| Build the binary | `npm run go:build` | Builds the pages, embeds them, writes `bin/fieldline`. The API suite needs it. |
| Contract types | `npm run fe:types`, then `git diff --exit-code -- frontend/src/shared/api-types.ts` | CI fails if the generated types differ from the commit. |
| API and UI suite | `npx vitest run` (or `npm test`) | Needs the database and a fresh `bin/fieldline`. |

## Test suites

### API suite (vitest)

`test/*.test.ts` are black-box tests. Each file starts `bin/fieldline` against a test database and calls its HTTP API. Run them with:

```bash
npm run db:up
npm run go:build
TEST_DATABASE_URL=postgres://fieldline:fieldline_dev_password@127.0.0.1:57010/fieldline_test npx vitest run
```

- **A test fails with `EADDRINUSE` on a port in 57000-57500.** Mock receivers listen on fixed ports there, and Linux may give the same port to an outgoing connection. Reserve the range once: `sudo sysctl -w net.ipv4.ip_local_reserved_ports=57000-57500`. CI does this.
- **vitest does not load `.env`.** `vitest.config.ts` reads `TEST_DATABASE_URL` from the shell and falls back to the development database on port 57010, database `fieldline_test`. Set the variable yourself if your test database is elsewhere. The suite refuses to reset any database whose name is not `fieldline_test` or `fieldline_test_N`.
- The suite runs one file at a time (`fileParallelism: false`) against one test database. Do not run two copies at once against the same database.
- `scripts/db-init/01-test-db.sql` creates the test databases in the development container.
- Files go to a temporary folder on local disk. `TEST_STORAGE=s3` runs the storage tests against an S3-compatible server instead. CI does not run that mode. See [Configuration: test settings](configuration.md#test-settings).
- Feature suites are named for what they test, for example `workflows-all.test.ts`, `integrations-mapping.test.ts`, `outbound-safety.test.ts`, `calendar-feeds.test.ts` and `field-permissions.test.ts`. `drop-install.e2e.test.ts` runs the Drop Install example end to end through the public API.

### UI smoke test

`test/ui-smoke.test.ts` opens the pages in a real browser with Playwright. CI installs the browser first:

```bash
npx playwright install --with-deps chromium
```

Locally the test tries Playwright's own browser first, then a preinstalled Chromium at `/opt/pw-browsers/chromium` if one is present. It is part of `npx vitest run`.

### Go tests

`go test ./...` runs the unit tests beside each package (for example `internal/config/config_test.go`, which covers the renamed `JMS_*` settings and the outbound policy, and `internal/geocode/geocode_test.go`). They need no database.

## Changing the API

The contract is `openapi/openapi.json`, edited by hand.

1. Edit `openapi/openapi.json`. Keep the layout it already uses.
2. Run `npm run openapi:export`. This normalises the file's layout and regenerates the frontend types (`frontend/src/shared/api-types.ts`). `npm run fe:types` regenerates only the types.
3. Implement the route in its module. Each module has a `Register` function, and `internal/server` calls them in turn (for example `geocode.Register`). The server validates requests against this spec, so keep the handler and the spec in step.
4. Add tests in `test/` that call the new endpoint, and cover its failure answers (problem codes).
5. Run `npm run go:build` and the API suite.
6. Commit `openapi.json` and the regenerated `api-types.ts` together. CI fails if the types are stale.

Breaking changes to an existing endpoint need an entry under `Changed` or `Removed` in the changelog, and a note in [upgrading](../upgrading.md) if existing installs are affected.

## Changing the database

1. Add `migrations/NNN_name.sql` with the next number (`016_…` after `015_integration_polling.sql`). Migrations are embedded, so rebuild the binary.
2. Each migration runs in its own transaction, under an advisory lock, and is recorded once. Keep it idempotent where practical, and do not edit an applied migration.
3. Add a test in the API suite for the behaviour the migration enables.

The event log is append-only by a trigger (migration `001`). Do not write a migration that drops that trigger. See [Security: event log](security.md#append-only-event-log).

## Changing the frontend

Read `.claude/skills/frontend-ui-ux/SKILL.md` before any change to `frontend/`. It sets the rules for layout, components, dialogs, drawers, tabs, empty, loading and error states, mobile and touch behaviour, and the wording of buttons and messages. Its `references/tokens.md` lists the theme tokens to use rather than raw colours.

Check a change with the skill's scripts:

```bash
node .claude/skills/frontend-ui-ux/scripts/contrast.mjs            # WCAG contrast of the theme pairs
BASE=http://127.0.0.1:57030 PAGES=/portal/,/board/ OUT=/tmp/shots node .claude/skills/frontend-ui-ux/scripts/shoot.mjs
```

`shoot.mjs` screenshots the pages at desktop and phone sizes in both themes and reports simple layout problems.

## Local FTP storage

`tools/ftps-dev` runs an explicit-TLS FTP server with a self-signed certificate:

```bash
go run ./tools/ftps-dev
```

It prints a user and password. In **Operations > File storage**, choose FTP with host `127.0.0.1`, port `57060`, those credentials, TLS `explicit`, and tick **Accept a self-signed certificate**. Files land in `./data/ftps`. It is for trying FTP by hand.

## CI

`.github/workflows/ci.yml` runs on every push and pull request. A newer run cancels an older run on the same branch.

- **`security`**: `govulncheck ./...` (reachable Go vulnerabilities) and `npm audit --audit-level=high` for the root and the frontend.
- **`test`** (PostGIS 17): install both dependency trees, check that the generated contract types are up to date, run the root and frontend typechecks, run `go vet` and `go test`, run `npm run go:build`, install Chromium, and run `npx vitest run`.

The API suite runs against a service container, so a local run needs the same database.

## Dependabot

`.github/dependabot.yml` opens update pull requests weekly for Go modules (`/`), the root npm project, and the frontend npm project. Minor and patch updates are grouped into one pull request per ecosystem to keep the queue short. GitHub Actions are checked monthly. Every update pull request runs the same CI jobs as any other change.

## Related pages

- [Architecture](architecture.md): the parts the code is split into.
- [Design](../DESIGN.md): the rules the code follows.
- [API](api.md): the contract as clients see it.
- [Releases and versioning](releases-and-versioning.md): how a change becomes a release.
- [Security](security.md): the checks and rules behind the tests.
- [Decisions and known gaps](decisions-and-known-gaps.md): what the tests do not cover, such as the S3 mode in CI.
