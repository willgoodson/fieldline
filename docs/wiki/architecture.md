# Architecture

Architecture is a short map of Fieldline's parts and how a request moves through them. The full design, data model and rules are in [Design](../DESIGN.md).

Fieldline is one Go process. It serves the API, the built pages, and the background workers. It keeps its state in PostgreSQL with PostGIS, and keeps photos and documents in a pluggable file store.

## The parts

```mermaid
flowchart LR
  subgraph Clients
    BR["Browser pages<br/>board, work orders, admin, ops, people"]
    FA["Field app<br/>phone, offline queue"]
    SYS["Other systems<br/>CRM, billing, GIS, 811"]
  end

  subgraph Server["Fieldline server (one Go binary)"]
    API["REST API<br/>OpenAPI contract, auth, scopes"]
    PAGES["Pages<br/>embedded in the binary"]
    IN["Inbound integrations<br/>mapping, message log"]
    WK["Workers<br/>outbox relay, webhook and email delivery, SLA check, cleanup"]
  end

  DB[("PostgreSQL + PostGIS<br/>jobs, events, config")]
  FS["File storage<br/>local disk, S3, FTP"]
  OUT["Outbound receivers<br/>webhook URLs, SMTP"]
  GEO["Address services<br/>US Census, Photon, Nominatim"]

  BR --> API
  FA --> API
  BR --> PAGES
  SYS -->|signed messages| IN
  IN --> API
  API --> DB
  API --> FS
  API -->|address lookup| GEO
  WK --> DB
  WK -->|signed webhooks, email| OUT
  WK --> FS
```

| Part | What it does |
|---|---|
| **Browser pages** | Vue 3 and TypeScript pages, one folder per page in `frontend/src/pages/`. They use the same API as other clients. |
| **Field app** | The `portal` page, for phones. Reads are cached, and writes queue on the phone when there is no signal. |
| **REST API** | The contract is `openapi/openapi.json`, which the server loads to check requests. Served at `/openapi.json`, with an API browser at `/docs/`. |
| **Inbound integrations** | Signed messages from other systems, turned into the same API calls by a mapping. Pull mode checks a URL on a schedule instead. |
| **Workers** | Run in the server process unless `FIELDLINE_RUN_WORKERS=false`. They relay events, deliver webhooks and email with retries, check SLA breaches, and clean up. |
| **PostgreSQL + PostGIS** | The system of record. Custom job fields are JSONB, validated against the job type's JSON Schema. Locations are PostGIS geometry. Search uses a trigram index. |
| **File storage** | Local disk (the default), S3-compatible storage, or FTP/FTPS, chosen in Operations. Each file records the back-end that holds it. |

## The server's modules

The Go code is in `internal/`, one package per module. The list below groups them. Every package is described in [Development: repository map](development.md#repository-map).

- **Work:** `jobs`, `workflow`, `sla`, `scheduling`, `attachments`, `forms`, `projects`, `usage`, `comments`, `alerts`.
- **Access:** `auth`, `secrets`, `setup`, `admin`.
- **Integration:** `webhooks`, `actions`, `transforms`, `integrations`, `email`, `calendar`, `reports`.
- **Platform:** `app`, `server`, `config`, `db`, `events`, `httpx`, `ids`, `mergepatch`, `netguard`, `storage`, `sync`, `geocode`, `workers`, `web`, `seed`, `testhooks`.

## How a change moves through the server

1. A client sends a request. The `auth` package checks the access token and the scopes for the route. Roles and scopes are read again on each request.
2. The handler calls a service in the owning module. The service validates the input against the OpenAPI schema and the job type's rules.
3. The change runs in one database transaction. Workflow guards run on the server, so every client follows the same rules.
4. The change writes an event in the same transaction. Events are append-only, so the event exists exactly when the change committed.
5. After commit, the outbox relay (a worker) matches the event to webhook subscriptions and action targets. Delivery workers send them with signatures and retries.
6. The change feed (`GET /events`) and the warehouse export read the same events, so a receiver that misses a webhook can catch up.

Two rules shape this flow. A job changes stage only through `POST /jobs/{id}/transitions`. A job stays on the workflow version it was created on, so publishing a new version affects new jobs only. See [Design: workflow engine](../DESIGN.md#workflow-engine).

## Offline field work

The field app keeps the last jobs, steps and forms in the phone's storage. Actions taken without signal are queued as commands with a client-generated ID. The server applies each command at most once and runs the same guards and permissions as the browser. A refused command comes back with its reason. Photos wait in IndexedDB and upload when there is signal. See [Field app](field-app.md#work-offline) and [Design: field app](../DESIGN.md#field-app).

## Where things live

| Need | Look in |
|---|---|
| The API contract | `openapi/openapi.json` (hand-edited) |
| Database schema | `migrations/`, applied in order |
| Pages | `frontend/src/pages/<name>/`, built to `internal/web/dist` and embedded |
| Settings | `internal/config`, and [Configuration](configuration.md) |
| Starter workflows and forms | `seed/fiber.json` |
| Mapping presets | `internal/transforms/presets.json` (outbound), `internal/integrations/presets/` (inbound) |

## Related pages

- [Design](../DESIGN.md): the full architecture, data model, workflow engine and rules.
- [Development](development.md): building, testing and changing the code.
- [API](api.md): how clients call the server.
- [Security](security.md): how the server protects access and outgoing connections.
- [Configuration](configuration.md): settings that change the parts above.
- [Decisions and known gaps](decisions-and-known-gaps.md): trade-offs already made.
