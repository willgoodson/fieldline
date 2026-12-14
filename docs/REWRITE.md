# Rewrite: Go backend, Vue 3 frontend

Decided 2026-12-13. The goals are one small deployable binary, lower memory, and a mainstream, long-lived stack. Behaviour must not change: the existing test suite is the referee.

## Rules every agent follows

1. **The contract does not change.**
   - The HTTP API stays the same: paths, status codes, JSON field names, problem+json error `code`s, headers (`ETag`, `If-Match`, `Idempotency-Key`, webhook signatures) and the event types and payloads.
   - `openapi/openapi.json` (exported from the TypeScript server) is the reference.
   - The database schema is the SQL in `src/db/migrations/` (moved to `migrations/`), unchanged, so existing databases keep working.
2. **The TypeScript tests are the referee.** `TEST_TARGET=go npm test` runs the whole vitest suite against the Go binary (see "Parity mode"). A module counts as ported only when its test files pass in parity mode. Don't weaken a test to make it pass; if a test relies on a TypeScript internal, add a test hook (below) and change the call site.
3. **Same data, same secrets.**
   - Client secrets are `scrypt$<salt b64url>$<hash b64url>` (N=16384, r=8, p=1, 32-byte key, Node's defaults).
   - Access tokens are HS256 JWTs signed with `JMS_TOKEN_SECRET`, with the same claims as `src/auth/plugin.ts`.
   - Webhook signing follows Standard Webhooks, as in `src/webhooks/signing.ts`.
   - IDs are ULIDs with the same prefixes (`src/lib/ids.ts`).
4. **Ports:** only 57000–57500. Parity runs start the Go server on `TEST_PORT_BASE` + 0..9. Each agent gets its own base and its own `jms_test_N` database and `jms-test-N` bucket.
5. **Never** read or print `.env`, `.demo-credentials.json`, `.demo-integrations.json`, tokens or secrets. Never run git commands that change state; the coordinator commits.

## Layout

```
go.mod                      module github.com/willgoodson/fieldline
cmd/fieldline/main.go       `fieldline serve | migrate | seed [--upgrade-workflows] | client create …`
internal/config             env config (same variable names as src/config.ts)
internal/db                 pgx pool, tx helper, advisory locks, migrations runner (same schema_migrations table)
internal/httpx              router, problem+json errors, request validation against openapi.json, ETag/If-Match, idempotency, auth middleware, scopes
internal/events             emit (with the advisory lock that keeps sequence = commit order), feed, outbox relay
internal/auth               clients, tokens, sessions, sign-in codes
internal/workflow           definition validation, guard engine, actions
internal/jobs …             one package per src/ module: jobs, scheduling, forms, attachments, sync, projects, usage, sla, integrations, webhooks, exports, actions, comments, admin, reports
internal/seed               fiber seed data (seed/fiber.json, shared with the TS tests during the transition)
migrations/*.sql            embedded with go:embed
frontend/                   Vue 3 + TypeScript + Vite multi-page app (see "Frontend conventions"); builds into internal/web/dist, embedded with go:embed
web/                        the plain-JS pages not ported yet (served as a fallback) and their shared/ helpers; removed page by page
```

**Libraries:**
- `net/http` routing (Go 1.22+ patterns), `pgx/v5`;
- `github.com/getkin/kin-openapi` for request validation against `openapi/openapi.json`;
- `github.com/golang-jwt/jwt/v5`, `golang.org/x/crypto/scrypt`, `github.com/oklog/ulid/v2`;
- the AWS SDK v2 S3 client for attachments.

Keep dependencies few.

**Validation semantics to copy:**
- The TypeScript server uses Ajv with `coerceTypes` and `removeAdditional: false`.
- Query strings are coerced, so `?limit=5` becomes a number.
- Body nulls are kept (Nullable unions are null-first).
- Bad requests answer 400 problem+json with the same `code` the TypeScript server uses; check `src/app.ts`'s error handler.

## Parity mode

`test/helpers.ts`:
- `setupTestEnv()` resets and seeds the database as now.
- With `TEST_TARGET=go` it then starts `bin/fieldline serve`, with `DATABASE_URL`, `JMS_TOKEN_SECRET`, the storage settings and `JMS_PORT=$TEST_PORT_BASE+k`, waits for `/health`, and returns an `app` whose `inject({ method, url, payload, headers })` makes a real HTTP request. That is enough for every existing test. `close()` stops the process.

**Test hooks** (only when `JMS_TEST_HOOKS=1`), used in place of tests that call TypeScript internals:
- `POST /_test/relay` is `relayOnce`.
- `POST /_test/deliver` is `deliverOnce`. Options go in the body as JSON: `now`, backoff and similar.
- `POST /_test/sla/notify-breaches` is `notifyBreaches`.

Pure-function unit tests (route ordering, engine, merge patch) are ported to Go `_test.go` files with the same cases, and the TypeScript originals stay until the TypeScript server is removed.

## Order

1. **Skeleton** (one agent):
   - config, db, migrations, httpx (errors, validation, auth, idempotency, ETag), events and feed;
   - `/health`, `/ready`, `/oauth/token` (client_credentials), `GET /me`, `/openapi.json`, static `web/` serving;
   - the parity-mode harness and test hooks.
   - Proven by `web-pages`, the platform auth tests and an events test passing in parity mode.
2. **Modules** in parallel, each owning its packages and the test files listed for it.
3. **Workers:** outbox relay, webhook delivery, SLA breach tick, upload cleanup, run as goroutines in `serve`.
4. **Vue frontend**, page by page, using the same API. The board, work orders, admin, ops, setup, sign-in and field app pages all keep their features, including the field app's offline queue, IndexedDB photos and service worker.
5. Remove the TypeScript server once the whole suite passes in parity mode and the pages pass the browser checks. The vitest suite stays as black-box API tests.

## Conventions

Written with step 1 (skeleton). Module agents follow these; change them here first if one does not fit.

**Layout of a module.** One package per `src/` module under `internal/` (`internal/jobs`, `internal/scheduling` …). It exposes `func Register(rt *httpx.Router, a *app.App)` and is wired in one line in `internal/server/server.go`. `app.App` holds the pool, config, storage (nil when S3 is not configured) and logger; take what you need from it, keep no globals. Repository functions take `ctx` first and a `db.Querier` (pool or transaction), so they work in and out of transactions. Views (API shapes) are structs whose `json` tags and field order mirror the TypeBox response schema: Fastify drops properties the schema does not list, so never return a raw map of a row. Timestamps go out through `httpx.ISOTime` (JavaScript's `toISOString`). IDs come from `ids.New("job")`.

**Add a route.** Use the OpenAPI path, which is also the route pattern:

```go
rt.Get("/jobs/{id}/tasks", h.listTasks, "jobs:read")              // scopes as in the TS requireScope
rt.Handle(httpx.Route{Method: "GET", Path: "/me/sessions", Scopes: []string{}, Handler: h}) // signed in, any scope
```

A handler is `func(w http.ResponseWriter, r *http.Request) error`. Read path params with `r.PathValue("id")`, the caller with `httpx.PrincipalOf(r)` (never nil behind scopes; `p.OrgScope()` is the TS `orgScope`), `httpx.RequestID(r)` and `httpx.SessionID(r)`. Respond with `httpx.JSON(w, status, v)` or `httpx.NoContent(w)`. Registering a path takes it over from the 501 stub automatically; `internal/server/tsroutes.go` records what each TS route required, so check your scopes against it, then add any role checks the TS handler or preHandler makes (e.g. webhooks). Routes are matched like Fastify (static segment beats parameter, a method mismatch is 404, no trailing-slash redirect).

**Validate.** Nothing to do: the router validates params, query, headers and JSON body against `openapi/openapi.json` before the handler runs, with Ajv's `coerceTypes: 'array'` and `useDefaults` (query `?limit=5` is a number, schema defaults are filled, `""` becomes `null` in a null-first union, a scalar becomes a one-element array). Read the result with `httpx.Bind(r, &body)`, `httpx.BindQuery(r, &q)`, or `httpx.BodyMap(r)` when key presence matters (`'orgId' in patch`). Use pointer fields for optional values. Order of the pipeline, as in Fastify: 404 → body parse (415/400 `FST_ERR_CTP_*`) → validation 400 `validation_failed` → Idempotency-Key → scopes 401/403 → handler. If the contract changes, re-export it from the TS server (`npm run openapi:export`); the Go binary embeds the file.

**Return errors.** Return an `*httpx.Error` from the handler: `httpx.NotFound("Job")`, `httpx.BadRequest(code, msg)`, `httpx.Conflict(code, msg, details)`, `httpx.Unprocessable(...)`, `httpx.PreconditionFailed(...)`, `httpx.PreconditionRequired(...)`, `httpx.Forbidden(...)`, or `httpx.New(status, code, title, details)`. They render as the same problem+json as `src/app.ts`. Postgres errors 23503/23505/23514/22P02/22007/22008 map to the same codes as in TS when returned unwrapped (or wrapped with `%w`); anything else is a logged 500 `internal_error`. Keep the TS `code` and `title` strings exactly: tests compare them.

**ETags.** `httpx.SetETag(w, version)` sends `"3"`; `httpx.IfMatch(r)` parses If-Match (nil when absent, 400 `invalid_if_match` when malformed). Answer 428 `precondition_required` or 412 `version_mismatch` as the TS service does.

**Idempotency.** Automatic for POST/PUT/PATCH/DELETE from an authenticated caller with `Idempotency-Key` (same table and semantics as `src/lib/idempotency.ts`). Set `ETag`, `Location` and `Content-Type` on the response writer before writing, because only those are replayed.

**Transactions and events.** Write with `db.WithTx(ctx, a.Pool, func(tx pgx.Tx) error { … })` or `db.InTx` for a result; called with a `pgx.Tx` instead of the pool it nests as a savepoint (the TS `inTx`). Emit events inside that transaction with `events.Emit(ctx, tx, events.New{Type, JobID, Subject, Actor: p.Actor(), RequestID: httpx.RequestID(r), Data})`: it takes the same advisory lock (727002) as TS, so `seq` order is commit order, and the event is visible only if the transaction commits. Event types and `data` payloads must match TS exactly (webhooks and the feed expose them). Other advisory locks: `db.XactLockText(ctx, tx, "workflow:"+key)` is `pg_advisory_xact_lock(hashtext($1))`.

**Parity tests.** `npm run test:go` builds `bin/fieldline` and runs the vitest suite against it (`TEST_TARGET=go`; set `TEST_PORT_BASE`, `TEST_DATABASE_URL`, `TEST_S3_BUCKET` for your slot). `setupTestEnv` resets and seeds with TS, starts `bin/fieldline serve` on a free port of `TEST_PORT_BASE`..+9 and returns an `app` whose `inject` does real HTTP. The Go server's stderr is shown in the test output. A test that needs a TS internal goes through a hook: `test/workers.ts` (`relayOnce`, `deliverOnce`, `notifyBreaches`) calls TS in normal mode and `POST /_test/…` (`internal/testhooks`, enabled by `JMS_TEST_HOOKS=1`) in Go mode; the workers agent implements those hooks. Tests that only touch `env.db` directly need nothing. Unit-test pure logic in `_test.go` files next to the code; tests that need Postgres read `TEST_DATABASE_URL` and skip without it (see `internal/events/events_test.go`). Before handing back: `go vet ./...`, `go test ./...`, your test files in parity mode, and `npm test` (TS) still green.

## Frontend conventions

Written with the first ports (`/signin/`, `/workorders/`). Later page ports follow these; change them here first if one does not fit.

**Layout.** `frontend/` is its own npm package (own `package.json`, lockfile and `node_modules`), because `vue-tsc` and `openapi-typescript` need the TypeScript 5 compiler API and the server uses TypeScript 7. Run `npm run fe:install` once. Root scripts: `fe:dev` (Vite on 57030, `FE_API` is the Go server it proxies to, default `http://127.0.0.1:57000`), `fe:build`, `fe:typecheck` (`vue-tsc`, includes the templates) and `fe:types` (regenerates `src/shared/api-types.ts` from `openapi/openapi.json`; run it after `openapi:export`). `go:build` runs `fe:build` first.

```
frontend/<page>/index.html      one folder per page = one URL (/<page>/); a bare shell with <div id="root">
frontend/src/pages/<page>/      main.ts (mountPage), <Page>Page.vue, page CSS, page components
frontend/src/shared/            the layer every page uses (never import from a page)
  api.ts, api-types.ts          typed client; generated types
  session.ts                    sign-in session, refresh, tab sharing (same localStorage keys as web/shared/app.js)
  problem.ts                    ApiError, describeError, problemText
  format.ts, fields.ts          dates, postal-order addressText, typed field specs from JSON Schema
  reference.ts                  job types, departments, crews, stages, loaded once
  theme.ts, theme-init.js       Auto/Light/Dark toggle; the head script is injected into every page by vite.config.ts
  toast.ts, dialogs.ts          toast(); confirmDialog() and askFields() as promises
  styles/base.css               the theme tokens, ported unchanged; use only these tokens, never raw colours
  components/                   AppShell, TopBar, LoginCard, AppDialog, ConfirmHost, FieldsHost, FieldControl, ToastHost,
                                ProblemAlert, SubmissionView, PhotoGrid, PhotoViewer, NotesThread
```

**Serving.** A page folder in `frontend/` is picked up by `vite.config.ts` (no list to edit). `vite build` writes `internal/web/dist/<page>/index.html` and `internal/web/dist/assets/`; the binary embeds that folder. For every built page Go serves the embedded one at `/<page>/` and ignores `web/<page>/`; pages that are not built fall back to `web/<page>/`, so the app works at every step. Hashed `/assets/*` is cached for a year, HTML revalidates. Folder names are checked against the API prefixes at startup as before. To finish porting a page: build it, check it, then delete `web/<page>/` and its entry in the old pages' nav if it is no longer needed. `web/shared/` stays until the last plain page is gone. `internal/web/dist/` is not committed (only `.gitkeep`), so run `fe:build` before `go build` (`npm run go:build` does).

**The API client.** Never hand-write a fetch to the API or a response type.
- Calls are `api.get('/jobs/{id}', { path: { id }, query: { include: 'tasks' } })`. The path, parameters, body and answer are typed from the contract, so a wrong field is a compile error.
- `api.patch('/jobs/{id}', { path, body, headers: ifMatch(job.version) })` for optimistic concurrency.
- Types of answers: `Answer<'/jobs/{id}', 'get'>`, and element types as `Answer<'/jobs', 'get'>['items'][number]`. Query and body types are `Query<…>` and `Body<…>`.
- Errors are `ApiError` (`status`, `code`, `body`); `status === undefined` means no signal. Show them with `describeError(err)`, `<ProblemAlert :error>` or `toast(describeError(err), 'err')`.
- The client renews the token before it expires and once on a 401; do not add your own refresh logic. The `jms:session` window event is still dispatched (the field app listens to it).

**A page.** `<Page>.vue` is `<AppShell title current login-intro :allow>` around the content. AppShell shows the sign-in card until a token works, follows sign-in/out in other tabs, mounts the toast/confirm/field-form hosts, and renders its slot only after `/me` answered, so `useMe()` is always safe inside. Pages that must work offline pass `offlineMe`. Routing is the URL itself: filters in the query string, a selected record in the hash (`#job=<id>`), read with a small `hashchange`/`popstate` handler; no Vue Router unless a page truly needs nested routes.

**State.** Composables and `ref`/`reactive` only; no store library. Module-level state is for things that really are page-wide (session, reference data, toasts). Everything else lives in the component that owns it and flows down as props and up as events. A section that changes data emits `changed` and the page reloads (`JobPage.vue`); do not patch local copies. Keep a list mounted (`v-show`) when coming back must keep its filters and scroll.

**Components.** `<script setup lang="ts">`, props typed by the contract types, no `any` (the one exception is `history.ts`, whose event payloads are not in the contract). Prefer a native element (`<dialog>`, `<details>`, `<form>` with `required`) over a custom widget, and keep the old labels, headings and `id`s that tests and users know. Number inputs: bind with `:value` and `@input`, not `v-model` (Vue would turn the text into a number). Use `Teleport to="body"` only for things that must sit outside `#root` (the print sheet, the photo viewer). Leaflet comes from `@/shared/leaflet` (bundled, marker icons wired); it is its own chunk, so only map pages pay for it.

**Styles.** `base.css` is the shared contract with the old pages: change tokens there only. Page CSS is a plain file imported by `main.ts`; shared helper classes (`.small`, `.block`, `.chip`, `.muted`) are in `base.css`/`shared.css`. Both themes must be checked: use `var(--…)` tokens only.

**Checks before handing a page back.**
1. `npm run fe:typecheck` and `npm run fe:build` clean; `go vet ./... && go test ./internal/web`.
2. `npm run go:build`, then `TEST_TARGET=go … npx vitest run` (the whole suite, including `test/web-pages.test.ts`, which also follows every `/assets/…` a built page references) and `npm test` for the TypeScript server.
3. A Playwright run against a Go server on your own port (own `jms_test_N` database): sign in with a client made by `bin/fieldline client create`, exercise the page's features in light and dark, and require no console errors or failed requests. Playwright's `colorScheme` option switches the theme. Never read or print the client secret.
