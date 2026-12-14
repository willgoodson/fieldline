# Field Job Management System (JMS) — Design Plan

## Context
The organization does field work for a fiber utility: installs, construction, splicing, locates, repairs. Each department (engineering, permitting, construction, splicing, QA, billing) tracks jobs in its own way, so nobody has a single answer to "what is the state of this job?". The JMS will be the **system of record for field jobs**: their lifecycle, who owns them, what was done in the field, and a full audit trail. Departments run their own configurable workflows on it, and other services (billing, CRM/BSS, GIS, inventory, 811 one-call, contractor portals, the field mobile app) read and write it through stable, well-documented interfaces.

Design goals: general across field work (fiber first), workflows changed by configuration rather than code, API-first, auditable, works for offline field crews, starts as one simple deployable and can grow.

Status: design approved 2026-12-10. Phases 1–4 are built, plus workflow actions, the offline field app, route ordering and the admin setup pages; see README.md and "Implementation notes" at the end. Each phase's "not yet built" list is as of that phase; later notes say what has since been built.

---

## 1. Ownership boundaries (what "source of truth" means)

| JMS **owns** (authoritative) | JMS **references** (another system is authoritative; the JMS stores IDs and a cached snapshot) |
|---|---|
| Jobs, tasks, status, workflow state | Customers / accounts → CRM/BSS |
| Assignments, schedules, crews' work records | Network assets (poles, FDH, closures, routes) → GIS |
| Field-collected data: forms, photos, redlines, as-builts | Materials catalog / stock → ERP/inventory |
| Holds/blockers, SLA timers, audit history | Invoicing → billing system |
| Time and material **usage** reported against a job | Employees/identity → IdP (SSO) |

Rule: every referenced entity is stored as `{system, external_id, snapshot, synced_at}`. The JMS never silently becomes a second source of truth for data it does not own.

## 2. Core domain model

- **Job**: the unit of field work. Fields: id (ULID), human number (`JOB-2026-004512`), `job_type`, workflow version and current stage, priority, location, parent job, external refs, custom data (JSONB), `version` (for optimistic locking).
- **JobType**: for example *Drop Install, Make-Ready, Underground Bore, Aerial Strand & Lash, Splicing, Locate Request, Fiber Cut / Outage, Maintenance Inspection*. Each type sets its workflow, its custom-field schema (JSON Schema) and its form templates.
- **Project / parent-child jobs**: a build project such as "FTTH Phase 3 – Area 12" is a parent job, and its children are bore, aerial, splice and test jobs. **Dependencies** (`blocks`/`blocked_by`) link jobs across departments. For example, splicing cannot start until construction is complete.
- **Task**: a piece of work inside a job that one department or crew owns (for example "Submit ROW permit" or "Splice FDH-12"). Tasks use a small fixed status set: `open → in_progress → done | cancelled`. They carry an assignee, a due date and an optional checklist or form.
- **Department / Team / Crew / Org**: crews can be internal or belong to **contractor orgs**. Contractors are first-class because fiber builds depend heavily on subcontracted work.
- **Assignment & Schedule**: which crew or person, which time window, and the estimated duration. Dispatch reads from and writes to this.
- **Location**: PostGIS geometry (point, line or polygon), an address, and optional GIS feature refs. A job can cover a route (line) or an area (polygon), not just one point.
- **Form submission**: a versioned form template (JSON Schema plus UI hints) and the submitted data. Examples: OTDR test results, splice reports, site safety checklists.
- **Attachment**: photos (with GPS and EXIF), documents, redlines and as-builts. Stored in a pluggable file store (local disk by default, S3-compatible or FTP/FTPS), with metadata in the database, including which store holds each file.
- **Hold**: a typed blocker (`permit_pending`, `locate_pending`, `customer_unavailable`, `material_backorder`, `weather`) with an owner and an expected clear date. Holds pause SLA clocks.
- **Time & Material entries**: labor hours and units used, such as feet of fiber, closures and footage bored. These feed billing and contractor pay. The JMS records the usage, and the ERP owns the catalog.
- **Comment / Activity**: the human-readable timeline.
- **Event (audit log)**: an append-only record of every state change, with actor, timestamp, before/after and source (UI, API client, integration).

## 3. Workflow engine (multi-department)

**Model:** each job type has a **versioned workflow definition** stored as data and edited by admins. A definition contains:
- **Stages** (a state machine), each owned by a department. Example *Drop Install*: `Received → Scheduled → Locate Pending → Ready → In Progress → QA Review → Complete → Closed`, plus `On Hold` and `Cancelled`.
- **Transitions** with:
  - **Guards**: required fields, required forms or attachments (for example "≥3 photos plus a light-level reading"), all stage tasks done, no open holds, role allowed.
  - **Actions**: create tasks for a department, set an SLA timer, assign by rule, create child jobs, emit domain events.
- **Parallel department work** happens through **tasks within a stage**, not through parallel states. A *Make-Ready* job in stage "Pre-Construction" can spawn engineering, permitting and pole-owner coordination tasks at the same time. The stage exits only when its guard is satisfied. This keeps the state machine simple and still models real concurrent work.

**Rules:**
- A job is **pinned to the workflow version** it was created under. Publishing a new version affects only new jobs. A migration tool can move existing jobs with an explicit stage mapping.
- State changes happen **only** through transition commands (`POST /jobs/{id}/transitions`), never by writing the status field directly. All guards run on the server, so the UI, mobile app and integrations follow the same rules.
- Build a purpose-built state machine. Do **not** adopt BPMN or Temporal in v1. If long-running, multi-system orchestration becomes necessary later, add an orchestrator that drives the JMS through its API.

## 4. Integration surface (how other services interact)

1. **REST API (OpenAPI 3.1, contract-first)**: the primary interface.
   - Resource endpoints: `/jobs`, `/jobs/{id}/tasks`, `/transitions`, `/holds`, `/attachments`, `/forms`, `/job-types`, `/workflows`.
   - Rich filtering (status, type, department, assignee, date ranges, **geo bbox/radius**, external ref), cursor pagination, sparse fields.
   - **Idempotency-Key** header on every POST, because integrations retry.
   - **ETag / If-Match** optimistic concurrency, so two writers never silently overwrite each other.
   - **External ID lookup**: `GET /jobs?external_ref=bss:SO-88231` and upsert-by-external-ref, so source systems never have to store JMS IDs.
2. **Outbound events**, delivered by a **transactional outbox**: an event is written in the same database transaction as the change, so events are never lost or emitted for rolled-back changes.
   - **CloudEvents** envelope and a versioned event catalog: `job.created`, `job.stage_changed`, `job.assigned`, `job.hold_added/cleared`, `task.completed`, `form.submitted`, `job.completed`…
   - Delivery v1: **signed webhooks** (HMAC), with retries, exponential backoff, a dead-letter queue and a replay UI.
   - **Change feed** `GET /events?after=<cursor>` lets any service catch up or rebuild state. This is the safety net if a webhook is missed.
   - Later: the same outbox publishes to a broker (NATS/Kafka) with no change to the domain code.
3. **Inbound integrations**: adapter modules per external system (BSS service orders → Drop Install jobs, 811 ticket responses → clear `locate_pending` holds, GIS feature updates → refresh snapshots). Each adapter is just an API client with its own credentials, so no special back doors exist.
4. **Auth for services**: OAuth2 client-credentials, with **scopes** per resource and action (for example `jobs:read`, `jobs:transition`, `events:subscribe`). Every write records the calling client in the audit log.
5. **Field mobile sync**: technicians are often offline in rural areas.
   - A delta sync endpoint returns the jobs assigned to a crew plus changes since a cursor.
   - The device queues commands (transitions, form submits, photos) with idempotency keys and replays them on reconnect.
   - Conflict policy: server guards win. A rejected command comes back to the technician as a visible error with the reason. It is never silently dropped.

## 5. Access control
- RBAC roles (admin, dispatcher, department lead, technician, contractor, read-only service).
- **Scoping**: department scoping, plus **org scoping** so contractors see only jobs and tasks assigned to their org.
- Field-level restrictions where needed, for example hiding customer PII from contractors.
- SSO via OIDC for people, and OAuth2 clients for services.

## 6. Recommended architecture & stack
- **Modular monolith**: one deployable, with clear internal modules (`jobs`, `workflow`, `scheduling`, `forms`, `attachments`, `integrations`, `events`, `identity`). Split a module into its own service only when there is a proven need.
- **PostgreSQL + PostGIS**. Custom fields go in JSONB, validated against the job type's JSON Schema. Generated columns and indexes promote frequently filtered custom fields.
- **TypeScript (Node, Fastify or NestJS)** API, generated from the OpenAPI spec. Background workers (outbox relay, webhooks, SLA timers, imports) use a Postgres-backed job queue (for example pg-boss or Graphile Worker), so v1 needs no extra infrastructure.
- **File storage** for attachments: local disk by default (uploads go through the server), S3-compatible (pre-signed URLs, so bytes skip the server) or FTP/FTPS (streamed by the server).
- Web admin and dispatch UI (map plus board plus calendar). The field app is a mobile/PWA client of the same API.
- Reporting: a read replica, or CDC into a warehouse. Analytics queries never run against the primary database.
- Observability: structured logs, traces, and per-integration metrics (webhook success rate, lag).

## 7. Example: Drop Install end to end
1. BSS creates service order → adapter calls `PUT /jobs?external_ref=bss:SO-88231` → Job created in `Received`; `job.created` emitted.
2. Auto-assign rule → Scheduling dept task; dispatcher schedules crew → `Scheduled`.
3. Transition action files 811 locate (via adapter) → hold `locate_pending` → stage `Locate Pending`; SLA clock paused.
4. 811 response clears hold → `Ready`. Tech (offline) starts job, completes install form + photos + light-level reading; syncs on reconnect.
5. Guard checks required evidence → `QA Review` → QA approves → `Complete` → `job.completed` webhook → billing activates service and invoices; CRM updates customer.

## 8. Phased roadmap
1. **Foundation**: domain model, workflow engine with versioning, REST API and OpenAPI spec, audit log, RBAC, outbox, webhooks, change feed. Two job types (Drop Install, Fiber Cut).
2. **Field**: mobile offline sync, forms and attachments, scheduling/dispatch board and map.
3. **Departments & projects**: parent/child jobs and dependencies, the admin workflow editor, contractor org portal, time and materials.
4. **Integrations**: BSS, 811, GIS and billing adapters; SLA reporting; warehouse export.
5. **Scale-out (as needed)**: broker-based event bus, extracting hot modules, route optimization.

## 9. Open decisions (to confirm before build)
- Which existing systems are in scope first (BSS/CRM, GIS vendor such as Esri, billing, 811 provider)?
- Contractor access: a portal in the JMS, or contractors' own systems over the API?
- Stack confirmation: the TypeScript + Postgres default.
- Hosting: cloud provider or on-prem.

## Environment constraint
Any service started locally or during testing (API, Postgres, object storage, workers, mock webhook receivers) must bind **only to ports 57000–57500**. Suggested allocation: API 57000, Postgres/PostGIS 57010, MinIO (S3) 57020/57021, admin UI 57030, mock webhook receiver 57040, test instances 57100–57199.

## 10. Verification (of the design, and later the build)
- **Design walkthrough**: trace these scenarios against the model and confirm every step has an owner, a guard and an event:
  - Drop Install (above)
  - Emergency fiber cut (create from NOC alarm, dispatch now, skip locate with an emergency override that is audited)
  - Multi-department FTTH build project with contractor crews
  - Offline technician conflict (job reassigned while the technician is offline)
- **When built**:
  - Contract tests generated from the OpenAPI spec.
  - Table-driven tests for workflow definitions (every transition with guards passing and failing).
  - Outbox tests that check exactly-once intent: no event without a commit.
  - Webhook replay and change-feed catch-up tests.
  - An end-to-end test that drives the Drop Install scenario purely through the public API, the way an external service would.

---

## Implementation notes (Phase 1, 2026-12-10)

Where the build refined or departed from the design above:

- **"On Hold" is not a stage.** Holds are typed records attached to a job. A job is `onHold` while any hold is open, and stages express workflow position only. This keeps holds orthogonal to every workflow: a hold can be added at any stage and blocks only the transitions that use the `noOpenHolds` guard.
- **Upsert path.** Upsert by external ID is `PUT /jobs/by-external-ref/{system}/{externalId}` rather than a query parameter.
- **OpenAPI.** Schemas are declared once in code (TypeBox). They validate requests, shape responses and generate `/openapi.json`, so the spec cannot drift from the server. `npm run openapi:export` snapshots it.
- **Change-feed ordering.** Event writers take a transaction-scoped advisory lock, so `sequence` order equals commit order and paging by `sequence` never skips an event. This limits event-writing throughput to one transaction at a time, which is ample for field-ops volumes. If it ever becomes a bottleneck, switch to an xid8-snapshot cursor.
- **Webhook semantics.** Delivery is at-least-once and unordered across events. Consumers de-duplicate on `webhook-id` and order by `sequence`. A new subscription receives events relayed after it was created; history comes from the change feed. Contractors cannot hold webhook subscriptions, so they use the org-scoped change feed instead.
- **People vs services.** Until OIDC lands, people are also API clients with roles. Roles and scopes are re-read on every request, so deactivating a client takes effect immediately.
- **Not yet built** (later phases): comments, job dependencies beyond parent/child, SLA pausing while on hold, workflow migration tool, OIDC.

## Implementation notes (Phase 2, 2026-12-10)

- **Bookings are separate from the job's org.** An assignment books a crew for a time window. Booking sets `assignedOrgId` to the crew's org, since that decides who can see the job. Moving a job to a crew from a different org must say so (`reassignOrg: true`), so a contractor never loses or gains a job by accident.
- **Conflicts warn, they don't block.** Dispatchers double-book on purpose (short jobs, split crews), so overlapping bookings are returned as `conflicts` alongside a successful response.
- **Evidence is counted, not trusted.** The `formSubmitted` and `attachments` guards count submissions and *stored*, non-deleted attachments in the database at transition time. A device saying "I uploaded 3 photos" counts for nothing until storage confirms the bytes. Evidence can be scoped to the current stage (for example the safety checklist for *this* visit) or the whole job.
- **Uploads and storage.** An upload is start, PUT, complete on every back-end. On S3 the PUT goes to a pre-signed URL; on local disk and FTP it goes to a signed, single-use-while-pending URL of this server, which checks size and content as the bytes arrive (S3 objects are checked at `complete`). Downloads use short-lived signed URLs handed out only to callers who can see the job. Settings are changed in /ops/ after a write/read/delete test; credentials are AES-GCM encrypted with a key derived from the token secret, so changing that secret means entering them again. Switching back-ends moves nothing: each file records where it is. S3 needs a CORS rule allowing PUT from the app's origin.
- **Offline sync is commands, not state.** Devices never upload job state. They queue the same commands the API offers, keyed by a client-generated id. Replay applies each id at most once (`sync_commands`), runs all normal guards and permissions, and reports per command. A stale `baseVersion` is a warning, not a rejection, because field data usually adds to a job rather than conflicting with it. Pull scope is "jobs with a non-cancelled booking for one of my crews"; `jobIds` lists the full scope every time, so a device can drop jobs taken away from it.
- **Form versions are immutable.** Submissions keep the template version they were validated against. Devices may submit against an older version they already have.
- **Dispatch board is a plain API client.** Static files served at `/board` use only public endpoints (plus two small additions useful to any client: `GET /me` and `GET /events/head`, and `hasAssignment` / `q` filters on `GET /jobs`). It has no build step. Leaflet is served from `node_modules`, and map tiles come from OpenStreetMap.
- **Not yet built from Phase 2:** the field mobile app itself (the sync API is ready for it), crew availability and shift calendars, and route optimization.

## Implementation notes (Phase 3, 2026-12-10)

- **Projects are jobs.** There is no separate project entity. A project is a parent job whose workflow coordinates departments, and the work itself is child jobs, each on its own department's workflow. This reuses everything jobs already have: guards, history, webhooks, scoping and the change feed. `createChildJobs` keeps the breakdown in configuration. Each child records which action key created it (`spawn_key`, unique per parent), so re-entering a stage never duplicates work.
- **Hand-offs are dependencies, not stages.** "Splicing can't start until bore and aerial are done" is a dependency between two jobs owned by two departments, enforced by a guard in the dependent job's workflow. A cancelled dependency is never treated as met: a planner must remove or replace it, so cancelling upstream work cannot silently release downstream crews. Cycle checks take a global advisory lock, which is fine at planning volumes.
- **Time & materials are usage, not prices.** The JMS records quantities against codes and who did the work. The ERP owns prices and the catalog; `usage_codes` is only a reference cache. A code's kind and unit are frozen once entries use it. The org on each entry (crew's org, else the contractor's own, else the job's, else the internal org) is what contractor pay groups by. Review enforces separation of duties: no one but an admin approves their own entries.
- **Migration is explicit and all-or-nothing.** Jobs stay pinned to their workflow version. An admin may move open jobs to a newer version with a stage map. If any selected job's stage has no match, nothing moves; the dry run lists them. Migration runs no guards or actions, because it changes the rules, not the work, and it is recorded as `job.workflow_migrated` (plus `job.stage_changed` when the stage key changes).
- **Three web clients, one API.** `/board`, `/admin` and `/portal` are static pages built only on public endpoints, sharing one sign-in module. The portal relies on API scoping alone; it never filters for security. In local dev, SeaweedFS allows cross-origin uploads by default; production object storage needs a CORS rule allowing PUT from the portal's origin.
- **Queries on one transaction run in sequence.** Guard evaluation, sync bundles and dependency listings gather facts with `runAll`, which runs in parallel on the pool and one at a time on a transaction client (pg 9 refuses overlapping queries on a client).
- **Not yet built from Phase 3:** SLA pausing while on hold, a form-based (non-JSON) workflow editor, a project view in the dispatch board, materials stock tracking (the ERP's job), and rollups for contractors (they see their child jobs, not the parent project).

## Implementation notes (Phase 4, 2026-12-10)

- **The SLA clock is a history table, not a timer.** `job_stage_history` holds one row per stint in a stage. The job's `sla_due_at` is the live due time and `sla_paused_at` marks a running pause. Resuming pushes the due time out by the paused duration and adds it to the stint's `paused_seconds`, so "working time" in reports is wall time minus time on hold. Breach detection is a worker query over open stints (`SKIP LOCKED`, once per stint), so a missed tick only delays the event; nothing is lost.
- **Adapters are API clients with a translator.** Each integration is a row plus an ordinary `service` API client. The adapter turns a message into the same service calls the REST API makes, so guards, scoping, events and audit all apply. A refusal the sender can't fix by retrying (a guard, a closed job) is a recorded outcome, not an error. Failures on data or state are stored as `failed` and answered with 422, so the sender's retries and an admin's replay both run them again; failures on our side answer 5xx and are not stored, so the sender's retries cover them.
- **Inbound uses the same signing as outbound.** Standard Webhooks in both directions, one secret per integration, and the sender's `webhook-id` de-duplicates. Unknown integrations, inactive ones and bad signatures all answer 401, so the endpoint reveals nothing without the secret.
- **Transforms only read.** A transform builds a receiver's payload from the event and current records at delivery time. It never writes. The receiver answers through its inbound integration, which keeps every change on one audited path. The 811 loop is the example: hold added → `onecall.v1` request → `ticket.created` → `ticket.responded` → hold cleared → transition.
- **Customer data stays referenced.** The BSS adapter stores the account id and order facts in the external-ref snapshot, never the customer's name or phone. The BSS stays the source of truth for customers.
- **The warehouse cursor is the event sequence.** Timestamps (`updated_at`) can commit out of order; the event sequence cannot (events are written under a lock). An export page scans events after the cursor and returns current rows for the jobs they touch. That re-sends some rows, which upsert loads absorb, but it never skips one.
- **Limits worth knowing.** An external ref links to one job (`(system, external_id)` is the key), so a GIS feature shared by many jobs needs a per-job id or a later many-to-many table. SLAs are wall-clock hours; business hours and calendars are not modelled. Integration traffic counts on `/ops` cover the last 24 hours.
- **Not yet built from Phase 4:** business-hours SLA calendars, an integration setup form in `/ops` (it uses the API), adapters for specific vendors' formats (these adapters define their own message shapes; a vendor's format needs a thin mapping in front), and a scheduled warehouse loader (the feed is pull-only).

## Implementation notes (workflow actions, 2026-12-10)

- **Actions name targets; admins set targets up.** `send` and `notify` reference a target by key. The target (URL, secret, payload transform) is configured separately, so workflow authors never handle endpoints or secrets, and one billing endpoint serves every workflow. A target is a webhook subscription with a `target_key` that receives only events addressed to it (`job.sent`, `job.notified` whose `data.target` matches), and reuses signing, retries and delivery history.
- **Alerts are for people in the field.** `notify` resolves its audience when the action runs: the crew booked on the job, department members, roles. It writes one inbox row per person. Contractors are only ever alerted about jobs assigned to their org. The alert text is fixed at that moment, so the inbox reads the same later even if the job changes.
- **This replaced event-type subscriptions for 811 and billing.** Sending is now an explicit, visible step in the workflow (and in the job's history) instead of a side effect of a hold or completion event. The `onecall.v1` and `billing.v1` transforms accept both, so either style works.

## Implementation notes (field slice, 2026-12-11)

- **The field app works offline (DESIGN §4.5).** Reads are cached on the phone per screen. Writes go to the REST API when there is signal, and are queued as `/sync/commands` when there isn't. That keeps online behaviour unchanged, including acting on open jobs not booked to my crew. On replay the server's rules win: refusals come back with the reason and stay listed until the tech dismisses them. Photos queue in IndexedDB because they don't fit in localStorage, and upload through the normal presign flow. A service worker keeps the app's own files so it opens with no signal. "Keep me signed in on this phone" also keeps the token in local storage, so the app opens with no signal after the browser was closed. The token itself still expires after `JMS_TOKEN_TTL_SECONDS` (1 hour by default), so a tech coming back into signal after that signs in again before the queue replays.
- **`GET /me/work` is the field app's single read.** It returns my crews, their bookings with the full job, and other open work for my departments (or my company, for a contractor). "Mine" is worked out by the server, not by the page.
- **Route ordering is a suggestion that dispatch applies.** Distances are straight-line between job locations: good enough to compare orders, not a drive time. A road-network service can replace `haversineKm` later without changing the API. Applying re-times only `scheduled` bookings, through the normal booking update. That way every move is audited, crews' phones see it on their next refresh, and conflict warnings still apply.

## Implementation notes (setup and refinement, 2026-12-11)

An audit of the whole app looked for dead ends: things a user could see but not do without the API. These were fixed:

- **People, crews, departments and companies have a page (`/setup`).** People are still API clients until OIDC, so "add a person" creates a client and shows its secret once; "reset secret" issues a new one, and the old one stops working at once. Deleting a department or company is refused, with the reason, while anything refers to it (workflows, crews, people, jobs). A department referenced only by history stays for good. An admin cannot deactivate themselves or drop their own `admin:clients`.
- **Workflows and job types have a full lifecycle.** Retire (no new jobs; running jobs continue on their version; job types using it are switched off) is the normal way out, and restore undoes it. Delete exists only for a workflow no job ever ran on, because a job's history needs the version it ran under. The same rule applies to job types.
- **Job fields are asked for, not just reported.** The board and the field app build typed prompts (date, number, choice, yes/no, rows for lists of objects) from the job type's JSON Schema, for any step blocked only by `requiredFields`/`requiredInput`. The values go as transition `input`, which the server merges into `customData` before the guards run. The board also edits job details directly (a merge patch).
- **Who may change what in the field.** Techs and contractors may edit only `description` and `customData`, techs only on jobs booked to their crew. They can put a job on hold and lift holds they added themselves. A hold added by a workflow or the office (an 811 locate, a permit) needs the office or the integration to clear it, so nobody can clear a locate and then dig. Department leads act only on jobs whose current stage is in their departments.
- **Field robustness.** A queued photo is kept on 401, 408, 429 and 5xx answers and retried. On a definite refusal it stays on the phone until the tech retries or discards it. Photos and forms carry the phone's location when it allows. Today's and tomorrow's jobs are prefetched into the phone's cache. Offline replays are serialized per client (an advisory lock held for the batch), so two tabs can't apply a command twice.
- **Smaller fixes.** Applying a route is one transaction (all bookings move or none). A booking can move to another company's crew with `reassignOrg`, as a new booking can. Deactivating a crew with live bookings is refused. Crews emit `crew.created`/`crew.updated` (members included). "Needs scheduling" counts only live bookings (scheduled, en route, on site), so work QA sent back reappears. Fiber Cut's emergency dispatch requires a booked crew, so its alert always has a recipient. Action targets are readable only with `admin:config`.
- **Still not built (at the time):** long-lived per-device sign-in, comments, a project view on the board, a task checklist in the field app, and management forms in `/ops`. All but the project view were built on 2026-12-13 (below).

## Implementation notes (field work, notes, search and setup, 2026-12-13)

An Opus review found the app felt incomplete because no page covered anyone's whole day. This round was built by five agents in parallel, each owning separate files and its own test database (`jms_test_1`…`6`), then integrated.

- **A sign-in is a family of refresh tokens.** `auth_sessions` stores hashes only. Refreshing rotates the token; presenting a replaced one again revokes the whole family (`refresh_token_reused`), except a retry within 30 s whose replacement was never used (an answer lost on bad signal). Expiry slides by `JMS_REFRESH_TTL_DAYS`. Access tokens carry `sid` and the auth hook checks the session, so signing out, deactivation and secret resets cut off access at once. Scopes are re-read at each refresh. Sign-in codes are 8 characters from an alphabet without look-alikes, one-time, 24 h, and lock after 5 wrong tries; the first half is hashed separately so wrong guesses count against the real code. The code and refresh grants are rate-limited per IP in memory (a shared limiter is needed behind several instances). `auth_method` and `idp_subject` leave room for OIDC (Entra ID first).
- **The browser keeps one session per device.** the frontend's `shared/session.ts` stores it in localStorage (session storage when "keep me signed in" is off). Tabs follow each other through the `storage` event and refresh one at a time with Web Locks. Only a refresh the server refuses signs you out; no signal leaves the session alone, so the field app's queue replays after a silent renewal.
- **Notes are their own records.** `job_comments` keeps the author's name and role as they were. Office-only notes are hidden from field roles (404), and their `comment.*` events carry `body: null, bodyWithheld: true` because the change feed is readable in the field. Office notes alert the booked crew, field notes alert the current stage's department, office-only notes alert no one, and the author never. Workflow `notify` and notes share one audience rule (`internal/alerts`). Offline notes use the command id as `clientCommentId`, so a note sent twice is stored once. Notes do not bump the job version.
- **The field app's "Now" is derived, not configured.** It comes from the booking status, the transitions and their guard failures, the tasks and the missing evidence. A form counts as the safety checklist when its key or name contains "safety".
- **Checklists are workflow tasks and gate the field hand-off.** `createTask` actions on the step that starts field work (Drop Install `start_install`, Fiber Cut `arrive`) make the crew's checklist. `tasksComplete` with `department: field_ops` on Submit for QA and Begin restoration means the crew finishes it before the job leaves the field, rather than billing discovering it at close. Tasks have no idempotency key, so checklist actions sit only on transitions that run once per job.
- **Drafts and photo downscaling live on the phone.** Form drafts are keyed by job and template and cleared once the form is sent or queued. Photos are shrunk to a 2560 px long side (JPEG 0.85) unless already small or not decodable; location travels separately.
- **Search is one trigram-indexed text per job.** `jobs.search_text` (number, title, address, external ref ids) is kept current by triggers on `jobs` and `job_external_refs`. Sorted lists page by keyset on (value, id); jobs with no SLA sort last. Overdue respects holds.
- **Technicians and tasks.** A technician changes a task only in their own department, and only on a job booked to a crew of theirs, unless no crew of that department is booked (department work such as an 811 locate). Department leads and contractors are limited to their departments.
- **Nullable request fields put null first.** The API's Ajv coerces types, and `string | null` turned a JSON null into "". All `Nullable` unions are now null-first.
- **Every setup task has a form.** Webhooks, integrations, action targets, form templates, usage codes and job-type fields are managed in `/ops` and `/admin`. A webhook test send is a real delivery of `webhook.test` to that subscription only, recorded in its history, never relayed elsewhere. The field builder edits JSON Schema without owning it: unknown keywords pass through, and an unchanged schema comes back byte for byte. Forms keep field order in `ui.order` because jsonb doesn't keep key order.
- **Pages are folders.** Every `frontend/<name>/` with an `index.html` is built and served at `/<name>/` without code changes; names that clash with API paths are refused at start-up (a `jobs` page once broke every route under `/jobs`).
- **First run is a page, not a script.** While no active admin exists, `GET /setup/status` says `needsSetup` and every page sends the browser to `/welcome/` (`shared/mount.ts`). `POST /setup` (public) takes an advisory lock, creates the internal organization, the first admin and, if asked, the fiber starter set in one transaction (the same `seed.FiberTx` that `fieldline seed` runs), and answers 409 `already_set_up` once an admin exists. The setup API shares its name with the `/setup/` people page: static routes win over the page mount, so both work, which is why `setup` is not in `web.APIPrefixes` (it would stop the server starting).
- **People sign in with a login name and password.** `grant_type=password` at `/oauth/token` checks a scrypt hash (`api_clients.password_hash`, the same format as client secrets), is rate-limited per IP like sign-in codes, and starts the same refresh-token session (`auth_method = password`). Admins set or reset a password at `PUT /clients/{id}/password`, which ends that person's sessions. Service clients keep client credentials and have no password. A fresh install configures no integrations, webhooks or action targets: workflows that send to a target key simply have nobody listening until it is set up in `/ops`.
- **Testing every workflow.** `test/workflows-all.test.ts` reads every published workflow and, for each stage and transition, checks the button is blocked with readable reasons when its rules are unmet, allowed for the right roles only, moves the job, runs its actions and records history. Coverage tests fail when a new transition, guard type or action type is untested.
- **Still not built:** a home page and role-based navigation, a review inbox for QA and leads, board capacity and time off, manager reports and an audit view, a project view, inline attachments in notes, stripping the site contact from outbound webhooks if it should not leave the system, and per-field order for job-type schemas.

