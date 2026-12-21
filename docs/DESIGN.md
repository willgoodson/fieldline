# Fieldline design

## Purpose

Fieldline is the system of record for field jobs at a fiber utility: installs, construction, splicing, locates and repairs. It holds each job's lifecycle, its owner, what was done in the field, and a full audit trail.

Departments run their own workflows on it. Other systems (billing, CRM/BSS, GIS, inventory, 811, contractors, the field app) read and write it through the API.

Goals:

- General across field work, fiber first.
- Workflows change by configuration, not code.
- API first.
- Auditable.
- Works for offline crews.
- One simple deployable that can grow.

For using the app, see the [user guide](wiki/Home.md).

## Stack

- **Server**: Go, one binary (`cmd/fieldline`). It serves the API, the pages and the background workers.
- **Frontend**: Vue 3 with TypeScript, built with Vite. Each folder in `frontend/` with an `index.html` is a page served at `/<name>/`: welcome, signin, board, workorders, portal, people, admin, ops and docs.
- **Database**: PostgreSQL with PostGIS. Custom fields are JSONB, validated against the job type's JSON Schema. SQL migrations are in `migrations/`.
- **API contract**: OpenAPI 3.1 in `openapi/openapi.json`. The server loads it to validate requests. It is served at `/openapi.json`, and the API browser is at `/docs/`.
- **Files**: pluggable storage: local disk (default), S3-compatible or FTP/FTPS.
- **Workers**: the outbox relay, webhook and email delivery, SLA breach detection and cleanup run in the server process. Integration replays are started by hand. `FIELDLINE_RUN_WORKERS=false` turns the workers off.
- **Maps**: Leaflet with OpenStreetMap tiles. Address suggestions come from the server, which asks the US Census, Photon and Nominatim (see [Operations](wiki/operations.md#address-lookup)).
- **Tests**: Vitest suites in `test/` start the built binary (`bin/fieldline`) and test its HTTP API as black-box checks. Run them with `npm test`.

Ports for anything started locally or in tests must be in 57000 to 57500.

## Ownership

| Fieldline owns | Another system owns (Fieldline keeps an ID and a snapshot) |
|---|---|
| Jobs, tasks, status, workflow state | Customers and accounts: CRM/BSS |
| Assignments, schedules, work records | Network assets: GIS |
| Forms, photos, as-builts | Materials catalog and stock: ERP |
| Holds, SLA timers, audit history | Invoicing: billing |
| Time and material usage on a job | People and identity: IdP |

A referenced entity is stored as `{system, external_id, snapshot, synced_at}`. Fieldline never becomes a second source of truth for data it does not own. The BSS adapter keeps the account ID and order facts, never the customer's name or phone.

## Domain model

- **Job**: the unit of work. It has an ID, a number, a job type, a pinned workflow version, a stage, a priority, a location, a parent, external refs, custom data and a `version` for optimistic locking.
- **Job type**: sets the workflow, the custom-field schema and the forms.
- **Project**: a parent job. Its children are jobs on other departments' workflows. There is no separate project entity.
- **Dependency**: links two jobs. A guard in the dependent job's workflow enforces it. A cancelled dependency never counts as met.
- **Task**: work inside a job owned by one department. Status: `open`, `in_progress`, `done`, `cancelled`. Tasks are never deleted.
- **Org, department, crew**: crews belong to your own company or to a contractor company.
- **Assignment**: a crew booked for a time window. Overlaps warn and do not block.
- **Location**: a PostGIS point, line or polygon, plus an address.
- **Form submission**: data against a versioned template. Versions are immutable.
- **Attachment**: a photo or document. Metadata is in the database. The file is in the store that was active when it was saved.
- **Hold**: a typed blocker with an owner. A job is on hold while any hold is open. Holds pause the SLA clock.
- **Usage**: time and materials recorded against T&M codes. Fieldline stores quantities. The ERP owns prices and the catalog.
- **Note**: a comment on a job, everyone or office only.
- **Event**: an append-only audit record of every change, with actor, time and source.

## Workflow engine

Each job type runs on a versioned workflow stored as data and edited in `/admin/`.

A definition has:

- **Stages**: a state machine. Each stage has a category (open, active, done, cancelled), an owning department and an optional SLA in hours.
- **Transitions**: each has guards and actions.
- **Guards**: required fields, forms, attachments, tasks done, no open holds, dependencies done, child jobs finished, T&M recorded or reviewed, and the role.
- **Actions**: create a task, hold or clear holds, cancel open tasks, create child jobs, notify people, send to a target.

Rules:

- A job is pinned to the version it was created on. Publishing affects new jobs only. An admin can migrate running jobs with a stage map. Migration is all or nothing, runs no guards or actions, and is recorded in history.
- A job changes stage only through `POST /jobs/{id}/transitions`. Guards run on the server, so every client follows the same rules.
- Parallel department work is tasks inside a stage, not parallel states.
- On hold is not a stage. Holds are records on the job.
- Evidence is counted from the database at transition time. A device claiming it uploaded photos counts for nothing until storage confirms them.
- A workflow can be retired and restored. It can be deleted only if no job ever ran on it.
- There is no BPMN or external orchestrator. If long-running multi-system orchestration is needed, build one that drives Fieldline through the API.

## Integration

**REST API**

- Filters, cursor paging, geo and external-ref lookup.
- `Idempotency-Key` on POST.
- `ETag` and `If-Match` for concurrency.
- Upsert by outside ID: `PUT /jobs/by-external-ref/{system}/{externalId}`.
- Bulk upsert (CSV import): `POST /jobs/import` takes up to 200 rows keyed by external ref. Each row is its own transaction, so a bad row fails alone; `dryRun` runs every row and rolls it back (without using job numbers). The column mapping and CSV parsing are in the browser, so the API stays format-free.

**Events**

- Written in the same transaction as the change (transactional outbox), as CloudEvents.
- Event writers take an advisory lock, so sequence order equals commit order. The change feed, `GET /events?after=`, never skips an event.
- Webhooks are signed (Standard Webhooks), retried with backoff, and recorded with a redeliver option. Delivery is at least once and unordered. Receivers de-duplicate on `webhook-id`.
- A transform builds a receiver's payload from the event at delivery time. Transforms only read.
- `template.v1` is a transform made of data: a JSON body with `{{ expressions }}`, extra headers and, for email, a subject and text. Presets (chat, alerting, SMS and push, email, automation, generic JSON and REST) are rows in `internal/transforms/presets.json`, not code paths, and are copied into a subscription when picked. A template's body can be JSON, form fields or text (`format`). A destination's secret credential (`auth`: bearer, Basic, a key header, or a `{{ secret }}` for the body) is sealed in `webhook_subscriptions.auth_sealed`, with only a masked view in `auth`. `POST /webhooks/preview` renders one without sending it.

**Inbound integrations**

- An integration is a row plus a `service` API client. Its mapping (config) turns a message into the same calls the REST API makes, so guards, scoping and audit all apply.
- The mapping is data, not code: per message type, expected fields, named values, steps (find or upsert a job by external ref or number, update fields, run a transition, cancel, add or clear a hold, add a note, create or complete tasks, stop) and a result. Values are expressions in the one mapping language (`internal/transforms/expr.go`, the expr language).
- The mapping is checked on save. A problem has a JSON pointer to the field, so the editor shows it in place.
- Steps are idempotent: jobs are matched by external ref, holds and tasks are not repeated, notes carry a client id, and only changed fields are sent. Replays rely on this.
- BSS, one-call and GIS are templates (`internal/integrations/presets/*.json`), not adapters. A template only fills in a new mapping.
- A dry run executes the mapping with reads only: it looks jobs up and evaluates guards, and writes nothing.
- Inbound messages use the same signing, with one secret per integration.
- Failures on data or state are stored as `failed` and answered with 422, so a replay runs them again. Failures on our side answer 5xx and are not stored.

**Action targets**

- `send` and `notify` name a target by key. Admins set the target (URL, secret, transform) up in `/ops/`. Workflow authors never handle endpoints.
- A target is a webhook subscription that receives only events addressed to its key.
- A subscription or target whose URL is `mailto:` is delivered as email through the SMTP server set up in `/ops/` (one row, password sealed like storage credentials). The template gives the subject and text. Email shares the delivery log, retries and redelivery of webhooks; a sent email is recorded as status 250.

**Calendar feeds**

- A crew, a person or a department has one live read-only iCalendar link, `/calendar/<token>.ics`. The token is 32 random bytes; the database keeps its SHA-256 for lookup and a sealed copy so the link can be shown again. Rotating or turning it off stops the old link at once.
- The feed is bookings (not cancelled) from 30 days back to 180 days ahead, one VEVENT per booking with UID `<assignment id>@fieldline`, times in UTC, RFC 5545 escaping and folding.

**Warehouse export**

- The cursor is the event sequence, not a timestamp. A page returns current rows for jobs the events touched. It may repeat a row. It never skips one.

## Access

- **People**: sign in with a login name and password, a one-time sign-in code, or a client ID and secret. Passwords are scrypt hashes.
- **Sessions**: a sign-in is a family of refresh tokens, one per device. Refreshing rotates the token. Reusing a replaced token revokes the family, except a retry within 30 seconds. Access tokens carry the session ID, so signing out, deactivation and secret resets cut off access at once.
- **Sign-in codes**: 8 characters, one time, valid 24 hours, locked after 5 wrong tries. Sign-in attempts are rate limited per IP in memory: 30 code or password attempts, 300 refreshes and 30 failed client-credential attempts per 15 minutes. `X-Forwarded-For` is read only from proxies listed in `FIELDLINE_TRUSTED_PROXIES`.
- **Services**: OAuth2 client credentials.
- **Roles**: admin, dispatcher, department lead, technician, contractor, read only, service. Each role sets default permissions (scopes). Roles and scopes are re-read on every request.
- **Scoping**: department leads act on their departments' jobs. Contractors see only jobs assigned to their company.
- **Field limits**: technicians and contractors edit only a job's notes and details. They clear only holds they added. A hold added by the office or a workflow needs the office to clear it.
- **Notes**: office-only notes are hidden from field roles, and their events carry no body.
- **Not built**: SSO through OIDC. The schema has room for it.

## Field app

- Reads are cached on the phone. Writes go straight to the API with signal, and queue as `/sync/commands` without.
- Each command has a client-generated ID and applies at most once. The server runs all guards and permissions. A refusal comes back with the reason and stays listed until the tech dismisses it. A stale `baseVersion` is a warning.
- `GET /me/work` is the app's single read: the person's crews, their bookings with full jobs, and other open work.
- Photos queue in IndexedDB and are shrunk before upload. Form drafts are kept per job and template.
- A service worker keeps the app's files so it opens with no signal.
- The Now card is derived from the booking status, the transitions, the tasks and the missing evidence. It is not configured. A form counts as the safety checklist when its key or name contains "safety".
- Checklists are workflow tasks. `tasksComplete` on the hand-off step makes the crew finish them before the job leaves the field.

## Dispatch

- The board is a client of the public API.
- Booking a crew sets the job's assigned company to the crew's company. Moving a job to another company's crew needs `reassignOrg`.
- Route planning suggests an order by straight-line distance. Applying it re-times only scheduled bookings in one transaction.
- Time and material review separates duties: only an admin approves their own entries.

## SLA

- `job_stage_history` holds one row per stint in a stage. The job's `sla_due_at` is the live due time.
- A hold pauses the clock. Resuming moves the due time out by the paused time.
- A worker finds breaches over open stints. A missed tick only delays the event.
- SLAs are wall-clock hours. There are no business-hour calendars.

## File storage

- An upload is start, PUT, complete on every back-end.
- On S3 the PUT goes to a pre-signed URL. On local disk and FTP it goes to a signed URL on this server, which checks size and content as the bytes arrive.
- Downloads use short-lived signed URLs, given only to people who can see the job.
- Each file records which back-end holds it. Switching back-ends moves nothing.
- Credentials are encrypted with a key derived from `FIELDLINE_TOKEN_SECRET`.
- S3 needs a CORS rule allowing PUT from the app's address.

## First run

- While no active admin exists, `GET /setup/status` says `needsSetup` and every page sends the browser to `/welcome/`.
- `POST /setup` is public. It takes a lock and creates the organization, the first admin and, if asked, the fiber starter set in one transaction. It answers 409 once an admin exists.
- A fresh install has no integrations, webhooks or action targets. A workflow that sends to a target key has nobody listening until the target is set up.

## Pages

- Every folder in `frontend/` with an `index.html` is built and served at `/<name>/`.
- A page name that clashes with an API path stops the server at start-up.
- The people page is `/people/`; `/setup` is only the first-run API.
- Search is one trigram-indexed text per job (number, title, address, external IDs), kept current by triggers.

## Limits

- An external ref links to one job. A GIS feature shared by many jobs needs a per-job ID.
- Event writing is serialized by the advisory lock. This is ample for field volumes.
- Rate limits are in memory. Several instances need a shared limiter.
- The user guide covers what is built. Not built: SSO, a review inbox, board capacity and time off, manager reports, a project view on the board, business-hour SLAs, a scheduled warehouse loader.

## Example: Drop Install

1. A BSS order arrives. The adapter calls `PUT /jobs/by-external-ref/bss/SO-88231`. A job is created in Received.
2. Dispatch books a crew. The stage moves to Scheduled.
3. A step requests an 811 locate and holds the job. The SLA clock pauses.
4. The 811 reply clears the hold.
5. The crew works offline: safety form, checklist, install form and photos. The phone syncs on reconnect.
6. Guards check the evidence. The job goes to QA Review, then Approved, then Closed.
7. A `job.sent` event reaches billing through an action target.

## Verification

- Contract tests from the OpenAPI spec.
- Table-driven tests of every workflow: each transition blocked with readable reasons when its rules are unmet, allowed for the right roles only, with its actions and history. Coverage tests fail when a new guard or action type is untested.
- Outbox tests: no event without a commit.
- Webhook replay and change-feed catch-up tests.
- An end-to-end test of Drop Install through the public API.
