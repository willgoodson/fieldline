# Fieldline: field job management

Source of truth for field jobs: installs, construction, splicing, locates and outage repair. It serves a fiber utility first but stays general across field work. Departments run their own configurable workflows. Other services integrate over a REST API, webhooks and a change feed.

Design: [docs/DESIGN.md](docs/DESIGN.md). This README covers **Phase 1 (Foundation)**, **Phase 2 (Field)**, **Phase 3 (Departments & projects)** and **Phase 4 (Integrations & reporting)**.

## Quick start

All local services bind only to ports **57000–57500**: API on 57000, Postgres on 57010, S3-compatible storage (SeaweedFS) on 57020, test webhook receivers on 57100–57199.

```bash
npm install
cp .env.example .env          # skip if .env already exists
npm run db:up                 # PostGIS on 127.0.0.1:57010 and object storage on 127.0.0.1:57020 (podman)
npm run db:seed               # migrations + fiber departments, job types, workflows, form templates
npm run demo                  # optional: crews, logins, ~13 jobs around Austin, TX and a build project
npm run client:create -- --name my-admin --role admin   # prints client_id / client_secret once
npm run dev                   # API on http://127.0.0.1:57000: /docs, /board, /workorders, /admin, /ops, /setup, /portal, /signin
npm run mock-systems          # optional: a mock 811 center and billing system on :57040 for the demo
```

The demo script writes its logins to `.demo-credentials.json` (git-ignored, never printed). Sign in with `demo-dispatcher` on `/board`, `demo-admin` on `/admin` (workflows), `/setup` (people, crews, departments, companies) and `/ops` (SLA, integrations, webhooks), and `demo-lonestar-tech` on `/portal`, the field app (a contractor tech; in-house techs use it too). The pages share one sign-in per browser tab. After changing a seeded workflow, run `npm run db:seed -- --upgrade-workflows` to publish it as a new version; existing jobs stay on the version they started with.

Get a token, then call the API:

```bash
curl -s -u "$CLIENT_ID:$CLIENT_SECRET" -d grant_type=client_credentials http://127.0.0.1:57000/oauth/token
```

```bash
curl -s -X PUT http://127.0.0.1:57000/jobs/by-external-ref/bss/SO-88231 \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"jobType":"drop_install","title":"Drop install - 12 Oak St","location":{"type":"Point","coordinates":[-97.74,30.27]}}'
```

## What Phase 1 includes

| Area | What exists |
|---|---|
| Domain | Jobs, tasks, holds, external refs, departments, orgs (internal and contractor), job types with a JSON Schema for custom fields, PostGIS locations (point, line, polygon) |
| Workflows | Versioned definitions stored as data. Stages are owned by departments. Transitions have guards (`requiredFields`, `requiredInput`, `fieldIn`, `noOpenHolds`, `tasksComplete`, `hasLocation`, `assignedOrg`) and actions (`createTask`, `addHold`, `clearHolds`, `cancelOpenTasks`). Jobs stay on the version they were created under. |
| Seeded config | **Drop Install** (received → scheduled → locate → ready → install → QA → activation → closed) and **Fiber Cut** (emergency: dispatch without waiting for the locate) |
| API | REST and OpenAPI 3.1 (`/openapi.json`, `/docs`). Filtering by stage, department, geo bbox or radius, external ref and custom data, with cursor pagination. Errors are returned as RFC 9457 problem+json. |
| Integration safety | `Idempotency-Key` on every mutation. `ETag` / `If-Match` optimistic concurrency (required on PATCH). Upsert by external id. |
| Events | Append-only event log that serves as the audit trail, the change feed (`GET /events`) and the transactional outbox. Events use the CloudEvents 1.0 format. |
| Webhooks | Signed per the [Standard Webhooks](https://www.standardwebhooks.com) spec. Retries with exponential backoff (about 3 h), then dead-letter, with a redeliver endpoint. |
| Auth | OAuth2 client credentials (JWT), with scopes per resource and action. Roles are checked by workflow transitions. Contractors see only their org's jobs. Department leads act only on jobs in their own departments. Techs and contractors may edit only a job's notes and details, and techs only on jobs booked to their crew. They can put a job on hold and lift holds they added themselves; holds from the workflow or the office (such as an 811 locate) are cleared by the office or the integration. |

## What Phase 2 includes

| Area | What exists |
|---|---|
| Crews and scheduling | Crews belong to an org (internal or contractor) and optionally a department. `POST /jobs/{id}/assignments` books a crew for a time window. Double-bookings come back as warnings, not errors. Booking moves the job to the crew's org; moving it to a different org needs `reassignOrg: true`. Crews update their own booking status (scheduled → en route → on site → completed); only planners change crews or times. `GET /schedule` is the dispatch view (up to 31 days). |
| Forms | Versioned templates (JSON Schema). Publishing a new version never changes past submissions, and devices can pin the version they have. Submissions are validated, de-duplicated by `clientSubmissionId`, and record the stage they were made in. Seeded: `site_safety`, `otdr_test`. |
| Attachments | Photos and documents go straight to S3-compatible storage with a presigned PUT, then `POST /attachments/{id}/complete` checks the stored size. Content types are allowlisted (100 MB max). Downloads use short-lived links. Deletes are soft, so the audit trail keeps them. |
| Evidence guards | New workflow guards: `hasAssignment`, `formSubmitted` (in this stage or anywhere on the job), `attachments` (minimum count by kind and tag). Drop Install now needs a crew booking to schedule, plus a safety checklist and 3 photos to submit for QA. Fiber Cut needs the safety checklist on site before restoration. |
| Offline sync | `GET /sync?cursor=` gives a field device its crew's jobs (with tasks, holds, bookings, forms and attachments) and the form templates, then only what changed. `POST /sync/commands` replays a queued batch (up to 100) in order. Each command is applied at most once, and each gets its own result. The server's rules win: a rejected command comes back with the reason (for example `not_assigned` if dispatch moved the job while the tech was offline). |
| Dispatch board | `/board`: a week grid of crews × days, a "needs scheduling" queue, and a map. Drag a job onto a crew and day to book it, or drag a booking to move it. A job drawer shows bookings, holds, tasks and every next step, with the reason each blocked one is blocked. It refreshes from the change feed. It uses only the public API. A crew-day with two or more scheduled bookings gets a **Route** button. It suggests an order that cuts travel (`GET /crews/{id}/route`: nearest neighbour + 2-opt on straight-line distance; bookings under way stay first, jobs with no location go last) and can re-time the day into it (`POST /crews/{id}/route/apply`). Each booking keeps its length, and every move shows in the job history. |

## What Phase 3 includes

| Area | What exists |
|---|---|
| Projects | A project is a parent job with its own workflow. The seeded **FTTH Build Project** goes design (engineering) → permitting → construction → closeout (billing). Releasing it to construction creates the department work as child jobs: underground bore and aerial construction, then splicing after both, then acceptance testing after splicing. `GET /jobs/{id}/rollup` gives progress by category, department and job type, what each child is waiting on, overdue children, and time & material totals. |
| Dependencies | `PUT`/`DELETE /jobs/{id}/dependencies/{otherId}` make one job wait for another, across departments and orgs. Cycles are rejected. The `dependenciesComplete` guard enforces the wait. When the last blocker finishes, `job.dependencies_met` tells the waiting department it can start. A contractor sees which jobs it blocks but not their titles. |
| Department work | Bore, aerial, splicing and acceptance-test job types share one shape: plan → schedule → work → lead review → complete. Work starts only when dependencies are done and the safety checklist is in. It is submitted only with its evidence: footage and as-builts for construction, splice count and OTDR results for splicing, OTDR and a test report for QA. The lead accepts only after time & materials are reviewed. |
| Time & materials | `POST /jobs/{id}/usage` records labor, equipment, materials or unit work against billable codes (`/usage-codes`, a cache of the ERP catalog). Entries are booked to the crew's org, so contractor pay is per company. Leads, dispatch or a service approve or reject them (one at a time or in bulk), and nobody but an admin reviews their own entries. A rejected entry needs a reason and is fixed by resubmitting. Approved entries are locked. `GET /usage?status=approved` is the export for billing and contractor pay. Offline devices record entries through sync (`recordUsage`). |
| New guards and action | `dependenciesComplete`, `childrenComplete`, `usageRecorded`, `usageReviewed`, and the `createChildJobs` action. The action creates each child once, however often its stage is entered. |
| Workflow admin | `/admin` shows each workflow as a diagram and as plain-language rules, edits drafts in a drag-and-drop editor (move stages, drag from a stage's handle to add a transition, side-panel forms for rules and workflow actions such as Notify people and Send to…) or as JSON. Both stay in sync, validation runs live, and publishing works the same either way. Stage positions are kept per browser. Its In-flight jobs tab shows how many open jobs are on each version and moves them to a newer one (`POST /workflows/{key}/migrations`): dry run first, map stages that no longer exist, then migrate. Each move is in the job's history. |
| Field app | `/portal` is the phone-first app for every field tech, in-house and contractor. **Today** lists my crew's bookings in time order, each with a big On my way / I'm on site / Done button and Directions. Upcoming covers the next 7 days, and Open jobs lists the rest of my crew's or company's open work. A bell shows alerts from workflow `notify` actions, and urgent ones stay in a banner until opened. A job shows what to do next, what's still missing (forms and photos, with the camera opening directly), the crew booking, files, and time & materials. Its data comes from `GET /me/work`, which returns my crews, their bookings with the full job and SLA clock, and other open jobs for my departments (or, for a contractor, my company). **No signal?** The app keeps working: every screen it has opened is saved on the phone, and booking status, steps, forms and time & materials entries (new ones, and fixes to rejected ones) are queued and sent through `POST /sync/commands` when signal returns. A fix is refused if someone changed the entry in the meantime. Photos wait in the phone's storage and upload then. A pill shows what is waiting, and anything the server refused on replay is listed with the reason. "Keep me signed in on this phone" (on the sign-in form) lets the app open with no signal after the browser was closed. When signal returns, an expired sign-in asks for the secret again, and queued changes wait until then. Today's cards show each booking's stop number in its crew's day. Contractors only ever see their own company's jobs; the API enforces this. |

## What Phase 4 includes

| Area | What exists |
|---|---|
| SLA clock | Every stint in a stage is recorded (`GET /jobs/{id}/stage-history`): when it started and ended, which transitions, time on hold, and whether it breached. Holds pause the clock: while a job has an open hold its due time stops counting, and when the last hold clears the due time moves out by the time spent on hold. `job.sla_breached` is emitted once per stint when a running clock passes its due time. Existing jobs were backfilled from the event log. |
| Reports | `GET /reports/sla` gives breach rate, median and 90th-percentile working time (time on hold excluded) and average time on hold, by department, stage or job type. `GET /reports/sla/at-risk` lists open work that is overdue or due soon, with held jobs last. `GET /reports/throughput` counts jobs created, completed and cancelled per day or week. Reports need `reports:read` and are not available to contractors. |
| Warehouse export | `GET /exports/{events,jobs,stage_history,usage}?after=<cursor>` streams NDJSON. The cursor is the event sequence, so incremental loads never miss a change. Each page returns the current rows of every job changed in it, to load as upserts by id. |
| Inbound integrations | An integration (`PUT /integrations/{key}`) connects one external system through an adapter. It gets its own service API client, so its changes are audited like anyone else's, and a signing secret. Systems post signed messages to `/integrations/{key}/inbound` (Standard Webhooks, no token). Every message is kept: retries are answered from the first result, and messages that fail on bad data or the job's state answer 422 and can be replayed from `/ops` after a fix. Adapters: **bss** (service orders create, update and cancel drop installs, keeping customer details in the BSS), **onecall** (811 tickets link to the job, complete the request task, and clear the locate hold and move the job on once every utility has marked; conflicts become tasks), **gis** (refreshes linked feature snapshots; a retired feature puts open work on hold). |
| Outbound transforms | A webhook subscription can name a transform to send a receiver its own payload instead of a CloudEvent: **billing.v1** (completed work orders with approved time & materials per code and company) and **onecall.v1** (locate requests when a job goes on a locate hold). Events a transform doesn't apply to are recorded as `skipped`. |
| Operations page | `/ops` shows work due soon or overdue, SLA performance, each integration's traffic with a message log and replay, and webhook delivery health with "retry dead". |

The demo creates the three integrations and two mock-backed subscriptions, and sends four BSS orders (one ignored, one failing for the replay demo). With `npm run mock-systems` running, order SO-DEMO-1001 goes through the 811 round trip on its own: locate request, ticket, partial answer, all marked, hold cleared, job ready. Secrets for this are in `.demo-integrations.json` (git-ignored).

## Running it day to day (no API calls needed)

| Who | Where | What |
|---|---|---|
| Admin | `/setup` | **People**: add a person (role, company, departments; permissions follow the role), with the sign-in secret shown once; edit, reset a secret, deactivate. **Sign-in code…** gives a one-time 8-character code and a `/signin/` link to send them (24 h, works once, locks after 5 wrong tries); the device then stays signed in for 30 days, renewing itself as it is used. **Devices…** lists where someone is signed in, with **Sign out this device** and **Sign out everywhere**; deactivating or resetting a secret signs them out everywhere at once. An admin can't lock themselves out. **Crews**: add, rename, set department, add and remove members, make a lead, deactivate (refused while the crew has live bookings). **Departments** and **Companies**: add, rename, delete (refused, with the reason, while anything still uses them). Crew changes are in the audit log (`crew.created`, `crew.updated`). |
| Admin | `/admin` | **+ New** workflow, blank or copied from another; it starts as a draft. **Retire** stops new jobs on a workflow (running jobs carry on) and switches its job types off; **Restore** undoes it. **Delete** only works for a workflow no job ever used. The **Job types** tab adds, edits, switches off and deletes job types; their fields are edited in a field builder (with a JSON view). **Forms**: new versions of checklists and test sheets in the same builder (text, numbers, yes/no, choices, dates, tables of rows) with a live preview; retire and re-enable. **T&M codes**: search, add, edit, (de)activate, and **Import CSV** with a preview before applying. |
| Admin | `/ops` | **Outbound webhooks**: add (event types picked from a list, optional transform), secret shown once, edit, pause, delete, **Send test event**. **Inbound integrations**: add from an adapter's defaults, inbound URL and secret shown once, **Rotate secret**, deactivate. **Action targets**: where workflow Send and Notify steps deliver, which workflows name each one, and a warning for names nobody has set up. |
| Office | `/workorders` | **Find any job**: search number, title, address or an external id (e.g. SO-88231); filter by status, type, department, stage, priority, hold, SLA (overdue or due within N hours), booking, crew and created date; sort by SLA due, priority, updated or created; **Export CSV** (up to 5000 rows). Filters live in the link. **Job page** (`/workorders/#job=<id>`): next steps, edit title, notes, priority, address, map pin and site contact, details, holds, tasks, bookings, photos and submitted forms, T&M, notes, history; **Print work order** gives a one-page sheet with signature lines. |
| Dispatcher | `/board` | **+ New job** from a call: type, title, notes, address, a pin on the map, and any job fields. **T&M to review** approves or rejects time & materials in bulk; the job drawer does it one entry at a time, next to the job's history. Steps that only need job fields ask for them with typed inputs (dates, numbers, choices), and **Edit details** fills in any field. Moving work to another company's crew asks first, then moves the job. The job drawer shows the notes thread and links to the full job page. |
| Field tech | `/portal` | Each job opens with a **Now** card: one big button for the next thing to do (On my way, I'm on site, the safety checklist, the checklist, missing photos and forms, the workflow step, then Finish visit), worked out from the job's own rules. The **checklist** is the job's tasks as big tick boxes, and must be done before the job leaves the field (Submit for QA; on a fiber cut, Begin restoration). **Photos** show as thumbnails (queued ones too), open full screen, can be deleted by whoever took them, and are shrunk on the phone before upload. Submitted forms open read-only with **Submit a correction**; a half-filled form stays as a draft on the phone. **Today** has a map of the day's stops with **Navigate to next stop**. A job's site contact has a call button. The app installs to the home screen. Steps that need fields ask for them the same way. Forms with a list (OTDR fibers) get a row-per-fiber table. A job shows the office's notes, why QA or a lead sent it back, its details and recent history. **Can't finish…** puts the job on hold with a reason dispatch sees right away. Photos carry the phone's location, and a photo the server refuses stays on the phone until the tech retries or discards it. Today's and tomorrow's jobs are saved on the phone in the background, so they open with no signal. |

**Job notes.** Every job has a Notes thread in the board drawer, the job page and the field app, with the author's name, role and time. Office users can mark a note *Office only*; technicians and contractors never see those. A note from the office alerts the crew booked on the job; a note from the field alerts the department that owns the current stage. Authors can edit for 15 minutes; deleting leaves "Note deleted". Notes written with no signal are sent with the offline queue.

**Themes.** Every page has a light/dark switch in its top bar (automatic follows the device).

## Workflow actions: alert people, send work to other systems

Workflows can alert people and hand work to other systems as part of a step, through two actions:

- **`notify`**: puts an alert in the inbox of the crew booked on the job, of departments and/or of roles. Techs see it in the field app (`GET /me/notifications`). Messages can use `{number}`, `{title}`, `{stage}` and `{address}`. With `target`, the alert also goes to a gateway (SMS, email, pager).
- **`send`**: sends the job to a target, such as billing or the 811 center.

Targets are set up once by an admin (`PUT /action-targets/{key}` with a URL and a transform: `billing.v1`, `onecall.v1` or `alert.v1`). Workflows only name the key, so a workflow can be written before a target exists. Until it does, sends are recorded in the job's history and go nowhere. Deliveries are signed and retried like any webhook, and show on `/ops`.

The seeded fiber workflows use them:
- **Drop install:**
  - the booked crew is alerted when scheduled, when locates are marked, and when QA sends the job back;
  - the locate request goes to `onecall`;
  - closing sends the job to `billing`.
- **Fiber cut:** dispatch and the NOC are alerted, `oncall` is paged on report, and the dispatched crew gets an emergency alert (Dispatch needs a crew booked first, so the alert always reaches someone).
- **Build work:** accepted work is sent to `billing`.

## Integrating a service

1. An admin creates a client: `POST /clients` with role `service` and only the scopes it needs.
2. **Write**: `PUT /jobs/by-external-ref/{system}/{id}` lets the service address jobs by its own IDs. Send an `Idempotency-Key` header so retries are safe.
3. **Move work forward**: call `GET /jobs/{id}/transitions` to see what is allowed and why something is blocked, then `POST /jobs/{id}/transitions`.
4. **React to changes**: `POST /webhooks` with the event types to receive (`job.*`, `task.completed`, …). Verify the `webhook-signature` header. De-duplicate on `webhook-id`. Order events by the `sequence` field.
5. **Never miss anything**: store the last `sequence` processed and poll `GET /events?after=<sequence>` to catch up. The feed is in commit order and never skips an event.

6. **Start from now**: `GET /events/head` returns the current end of the log, so a new consumer can skip history.

Event types: `job.created`, `job.updated`, `job.assigned`, `job.stage_changed`, `job.completed`, `job.cancelled`, `job.external_ref_linked`, `task.created`, `task.updated`, `task.completed`, `hold.added`, `hold.cleared`, `workflow.published`, `crew.created`, `crew.updated`, `assignment.created`, `assignment.updated`, `form_template.published`, `form.submitted`, `attachment.added`, `attachment.deleted`, `job.dependency_added`, `job.dependency_removed`, `job.dependencies_met`, `job.workflow_migrated`, `usage.recorded`, `usage.updated`, `usage.approved`, `usage.rejected`, `usage.deleted`, `job.sla_breached`, `job.external_ref_updated`, `job.sent`, `job.notified`, `comment.added`, `comment.edited`, `comment.deleted`, `session.created`, `session.revoked`, `sign_in_code.created`, `webhook.test`.

`GET /me` returns the calling client's role, effective scopes, org and departments.

Added in this iteration:
- **Search and sort**: `GET /jobs` matches `q` against address text and external ref ids too, sorts with `sort=created|updated|slaDue|priority` and `order` (stable keyset paging), filters by `overdue`, `slaDueBefore`, `crewId`, `scheduledFrom`/`scheduledTo`, and `include=nextBooking`. Jobs carry `siteContact {name, phone, notes}`, set by the office.
- **Notes**: `GET`/`POST /jobs/{id}/comments`, `PATCH`/`DELETE /comments/{id}`, and the sync command `addComment`.
- **People's sign-in**: `POST /clients/{id}/sign-in-codes`; `POST /oauth/token` with `grant_type=urn:field-jms:sign-in-code`, `grant_type=refresh_token`, or `client_credentials` plus `issue_refresh=true` (people only; services get no refresh token); `GET /me/sessions`, `DELETE /me/sessions/current`, `DELETE /sessions/{id}`, `GET`/`DELETE /clients/{id}/sessions`. Config: `JMS_REFRESH_TTL_DAYS` (default 30).
- **Webhook test send**: `POST /webhooks/{id}/test` returns `{ok, status, latencyMs, error?}` and is kept in the delivery history. `GET /form-templates?includeRetired=true` (admin) lists retired forms.

## Development

```bash
npm test               # 570 tests (including a walk through every step of every seeded workflow) against the jms_test database and a jms-test-attachments bucket
TEST_DATABASE_URL=postgres://jms:jms_dev_password@127.0.0.1:57010/jms_test_2 TEST_S3_BUCKET=jms-test-2 npm test   # a separate copy (jms_test_1…6), so runs never clash
npm run typecheck
npm run build && npm start
npm run openapi:export # writes openapi/openapi.json
```

Code layout: `src/workflow` (definition format and guard engine), `src/jobs` (domain service, queries, routes), `src/events` (log, outbox, feed), `src/webhooks` (relay and delivery workers, signing), `src/scheduling` (crews, bookings), `src/forms`, `src/attachments` (storage and upload flow), `src/sync` (offline pull and command replay), `src/projects` (dependencies, rollup), `src/usage` (time & materials), `src/sla` (clock, reports), `src/integrations` (adapters, inbound, transforms), `src/exports` (warehouse feed), `src/auth`, `src/admin`, `src/seed/fiber.ts` (data in `seed/fiber.json`), `migrations/` (shared by the TypeScript and Go servers), `web/` (plain-JS clients with no build step: `board`, `workorders`, `admin`, `ops`, `setup`, `portal`, `signin`, and `shared` for sign-in, API calls, themes, notes, evidence and field prompts). Every folder under `web/` is served as a page at `/<name>/`; a name that clashes with an API path stops the server from starting.

## License

MIT. See [LICENSE](LICENSE).
