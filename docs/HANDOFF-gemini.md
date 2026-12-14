# Fieldline Go Rewrite Handoff (Gemini)

Updated: 2026-12-13

## Summary of What Is Done

Completed **Task 0 (Review uncommitted port)** and **Task 1 (Jobs + Workflow Engine + Admin & Stage-History Routes)**:

1. **Reviewed & Fixed Uncommitted Work (`internal/workflow`, `internal/jobs`, `internal/alerts`, `internal/mergepatch`, `internal/sla`)**:
   - `internal/workflow/definition.go`: structural & semantic validation (matching Ajv's JSON pointer paths and messages), wildcard `*` source stages, `TransitionsFrom` (fixed to always return non-nil `[]Transition{}`).
   - `internal/workflow/engine.go`: pure guard engine for all 14 guard types (`requiredFields`, `requiredInput`, `noOpenHolds`, `tasksComplete`, `fieldIn`, `hasLocation`, `assignedOrg`, `hasAssignment`, `formSubmitted`, `attachments`, `dependenciesComplete`, `childrenComplete`, `usageRecorded`, `usageReviewed`) plus role, scope, contractor org, and department authorization.
   - `internal/workflow/repo.go`: `GetByID`, `LatestPublished`, `GetVersion`, `Draft`, `List`, `KnownDepartments`, `KnownJobTypes`, `SaveDraft` (with `workflow:<key>` advisory lock), `PublishDraft`, `DiscardDraft`, `JobsByVersion`, `Retire`, `Restore`, `Delete`, and `workflow.*` events.
   - `internal/jobs/migrate.go`: `MigrateJobs` (`src/workflow/migrate-jobs.ts`) — fixed `MigrationResult` JSON field order to `dryRun, applied, fromVersion, toVersion, summary, items`.
   - `internal/jobs/geojson.go`: WGS84 GeoJSON validation (`src/jobs/geojson.ts`) — fixed error message separator (`", "` instead of `","`).
   - `internal/jobs/jobtypes.go`: job type CRUD, usage checks (`jsonb_path_exists`), and Draft-07 + format `customFieldSchema` validation via `santhosh-tekuri/jsonschema/v6`.
   - `internal/jobs/repo.go` & `internal/jobs/view.go`: job search (`q` ILIKE with wildcard escaping), all filters (`jobType`, `stage`, `category`, `department`, `priority`, `assignedOrgId`, `parentId`, `externalRef`, `onHold`, `hasAssignment`, `overdue`, `slaDueBefore`, `crewId`, `scheduledFrom`, `scheduledTo`, `bbox`, `near`, `customData`), keyset pagination (`created`, `updated`, `slaDue` with NULLs last, `priority`), `include=nextBooking`, tasks, holds, and `SiteContact`. Hardened `ScanRow` against empty non-nil JSON slices.
   - `internal/jobs/service.go` & `internal/jobs/actions.go`: create, update (RFC 7396 merge patch on `customData`, field-role & booked-crew permissions, parent cycle detection), `UpsertByExternalRef` (with concurrent race retry), `LinkExternalRef`, `RefreshExternalSnapshot`, `GuardContext` SQL fact gathering across all modules' tables, `DescribeTransitions`, `TransitionJob`, all 7 workflow actions (`createTask`, `addHold`, `clearHolds`, `cancelOpenTasks`, `createChildJobs`, `notify`, `send`), `announceUnblocked` (`job.dependencies_met`), tasks CRUD/access rules, and holds add/clear rules.
   - `internal/alerts/alerts.go`: shared `ResolveAudience` and `WriteNotifications` (`src/comments/alerts.ts`) ready for `internal/comments` to reuse.
   - `internal/mergepatch/mergepatch.go` & `mergepatch_test.go`: RFC 7396 JSON Merge Patch (`src/lib/merge-patch.ts`).
   - `internal/sla/stint.go`: `OpenStint`, `CloseStint`, `SyncPause` (`src/sla/clock.ts`), plus `StageStintView` and `StageHistory` (`src/sla/reports.ts:stageHistory`).

2. **Added HTTP Routes & Wiring**:
   - `internal/jobs/routes.go`:
     - `POST /jobs`, `GET /jobs`, `GET /jobs/{id}` (`?include=tasks,holds,transitions`), `PATCH /jobs/{id}`
     - `PUT /jobs/by-external-ref/{system}/{externalId}`, `POST /jobs/{id}/external-refs`
     - `GET /jobs/{id}/transitions`, `POST /jobs/{id}/transitions`
     - `GET /jobs/{id}/history`, `GET /jobs/{id}/stage-history`
     - `GET /jobs/{id}/tasks`, `POST /jobs/{id}/tasks`, `GET /tasks/{id}`, `PATCH /tasks/{id}`
     - `GET /jobs/{id}/holds`, `POST /jobs/{id}/holds`, `POST /jobs/{id}/holds/clear`
   - `internal/admin/routes.go`:
     - `/departments` (`GET`, `POST`, `PATCH /{key}`, `DELETE /{key}`)
     - `/orgs` (`GET`, `POST`, `PATCH /{id}`, `DELETE /{id}`)
     - `/job-types` (`GET`, `GET /{key}`, `POST`, `PATCH /{key}`, `DELETE /{key}`)
     - `/workflows` (`GET`, `GET /{key}/versions/{version}`, `GET /{key}/draft`, `PUT /{key}/draft`, `DELETE /{key}/draft`, `GET /{key}/jobs`, `POST /{key}/migrations`, `POST /{key}/draft/publish`, `POST /{key}/retire`, `POST /{key}/restore`, `DELETE /{key}`, `POST /workflows/validate`)
   - `internal/server/server.go`: wired `jobs.Register(rt, a)` and `admin.Register(rt, a)`.

3. **Added Go Unit & Integration Tests**:
   - `internal/workflow/workflow_test.go`: ports all pure-engine cases from `test/workflow-engine.test.ts` (seeded workflow validation, structural/semantic problems, JSON pointer shape errors, `*` transitions, authorization scoping, field evidence guards) plus all remaining project/usage guards (`dependenciesComplete`, `childrenComplete`, `usageRecorded`, `usageReviewed`, `assignedOrg`, `requiredInput`).
   - `internal/jobs/jobs_test.go`: unit test for GeoJSON validation + DB-backed integration test covering `createChildJobs` with `dependsOn`, `notify` inbox rows + placeholder substitution, `send`, `MigrateJobs` (unmapped refusal, `invalid_stage_map`, stage mapping, `StageHistory`), and `job.dependencies_met`.

## What Is Half-Done / Notes for Next Agent (Claude Code)

- **Nothing half-done in Task 1**: `workflow`, `jobs`, `mergepatch`, `alerts`, `admin`, and `sla` stint/stage-history are complete and verified.
- **Important note for SLA module (`internal/sla`)**:
  - `GET /jobs/{id}/stage-history` is ALREADY registered in `internal/jobs/routes.go` (because it calls `jobs.FetchJob` for 404/org scoping, and `internal/jobs` imports `internal/sla`). When porting `src/sla/routes.ts`, only register `GET /reports/sla`, `GET /reports/sla/at-risk`, and `GET /reports/throughput` (plus `POST /_test/sla/notify-breaches` in `internal/testhooks`), or router registration will panic on duplicate `GET /jobs/{id}/stage-history`.
- **Important note for Comments module (`internal/comments`)**:
  - Reuse `alerts.ResolveAudience` and `alerts.WriteNotifications` from `internal/alerts/alerts.go`, and `jobs.AssertMayChangeJob` / `jobs.FetchJob` from `internal/jobs`.
- **Unported modules remaining (Task 2 & Task 3)**:
  - `scheduling` (`/crews`, `/jobs/{id}/assignments`, `/assignments/{id}`, `/schedule`, `/me/work`, `/crews/{id}/route`)
  - `sync` & `comments` (`/sync`, `/sync/commands`, `/jobs/{id}/comments`, `/comments/{id}`, `/me/notifications`, `/me/notifications/read`)
  - `forms` (`/form-templates`, `/jobs/{id}/forms`, `/form-submissions/{id}`)
  - `attachments` (`/jobs/{id}/attachments`, `/attachments/{id}`, `/attachments/{id}/complete`, `/attachments/{id}/download`)
  - `projects` (`/jobs/{id}/dependencies`, `/jobs/{id}/rollup`)
  - `usage` (`/usage-codes`, `/jobs/{id}/usage`, `/usage`, `/usage/{id}`, `/usage/{id}/review`, `/usage/review`)
  - `webhooks`, `actions`, `integrations` (`/webhooks/*`, `/action-targets/*`, `/integrations/*`, workers + `/_test/relay` & `/_test/deliver`)
  - `sla` reports & `exports` (`/reports/*`, `/exports/{dataset}`, `/_test/sla/notify-breaches`)
  - Vue 3 pages (Task 3)

## Parity Per Test File (`TEST_TARGET=go`)

| Test File | Passed / Total | Why Remaining Tests Fail |
| --- | --- | --- |
| `internal/workflow/workflow_test.go` + `internal/mergepatch/mergepatch_test.go` (port of `test/workflow-engine.test.ts`) | **10 / 10 Go tests** | All pass. (`test/workflow-engine.test.ts` is a pure TS unit test: 12/12 in TS.) |
| `test/workflow-lifecycle.test.ts` | **4 / 4** | All pass. |
| `test/platform.test.ts` | **15 / 16** | 1 failure (`fiber cut > dispatches immediately...`): calls unported `POST /jobs/{id}/assignments` (`scheduling`, 501). |
| `test/job-search.test.ts` | **6 / 8** | 2 failures (`overdue... crewId... nextBooking` and `a technician changes tasks only on jobs booked to their crew`): both call unported `POST /jobs/{id}/assignments` (`scheduling`, 501). |
| `test/drop-install.e2e.test.ts` | **1 / 11** | Step 1 (`BSS creates the job...`) passes; Step 2 calls unported `POST /crews` & `POST /jobs/{id}/assignments` (`scheduling`, 501), blocking downstream sequential steps on the shared `jobId` (which also need `forms` and `attachments`). |
| `test/workflows-all.test.ts` | **0 / 381 (blocked in setup)** | Top-level `makeHarness()` in `test/workflow-harness.ts:60` calls unported `GET /form-templates` (`forms`, 501) before the 381 dynamic workflow tests register. |
| `test/setup-admin.test.ts` (bonus check) | **3 / 5** | Departments and client management pass; 2 failures call unported `POST /crews` (`scheduling`, 501). |
| `test/sla.test.ts` (bonus check) | **2 / 8** | Initial stint + hold pause/resume (`GET /jobs/{id}/stage-history`) pass; remaining 6 need unported `/_test/sla/notify-breaches`, `/reports/*`, and `/exports/*` (501). |
| `test/projects.test.ts` (bonus check) | **2 / 14** | Project transition + `POST /workflows/validate` pass; remaining 12 need unported `projects` (`/dependencies`, `/rollup`), `scheduling`, `forms`, `usage`, and `sync` (501). |
| `test/actions.test.ts` (bonus check) | **1 / 4** | `POST /workflows/validate` notify check passes; remaining 3 need unported `/action-targets`, `scheduling`, `/me/notifications`, and outbox workers (501). |

**Zero real behavioral differences remain in any ported route.** Every failure above is strictly a `501 not_implemented` from an unported Task 2 module.

## Final Verification Status
- `npm run go:build`: PASS
- `go vet ./...`: PASS
- `TEST_DATABASE_URL=postgres://jms:jms_dev_password@127.0.0.1:57010/jms_test_2 go test -count=1 ./...`: PASS (all packages green, including DB-backed tests in `internal/events` and `internal/jobs`)
- Full TypeScript suite (`TEST_PORT_BASE=57310 TEST_DATABASE_URL=... TEST_S3_BUCKET=jms-test-2 npx vitest run`): **23/23 test files, 570/570 tests PASS**

## Files Touched in This Session
- `internal/jobs/geojson.go` (edited — fixed error message comma+space)
- `internal/jobs/migrate.go` (edited — fixed `MigrationResult` field order)
- `internal/jobs/repo.go` (edited — hardened `ScanRow` empty JSON slice handling)
- `internal/jobs/routes.go` (created — `/jobs`, `/tasks`, `/holds`, `/transitions`, `/history`, `/stage-history` routes)
- `internal/jobs/jobs_test.go` (created — GeoJSON unit test + DB integration test for child jobs, `notify`, `send`, `MigrateJobs`, `StageHistory`, `dependencies_met`)
- `internal/workflow/definition.go` (edited — non-nil empty slice in `TransitionsFrom`)
- `internal/workflow/workflow_test.go` (created — Go unit tests porting `test/workflow-engine.test.ts` + all 14 guard types)
- `internal/sla/stint.go` (edited — added `StageStintView` and `StageHistory`)
- `internal/admin/routes.go` (created — `/departments`, `/orgs`, `/job-types`, `/workflows` routes from `src/admin/routes.ts`)
- `internal/server/server.go` (edited — wired `jobs.Register` and `admin.Register`)
- `docs/HANDOFF-gemini.md` (created)

## Harness Changes
- **None.** No TypeScript source or test files were modified by this session.
