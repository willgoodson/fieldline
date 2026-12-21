# Fieldline

[![CI](https://github.com/willgoodson/fieldline/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/willgoodson/fieldline/actions/workflows/ci.yml)
![Version](https://img.shields.io/badge/version-0.2.0-blue)
![Go](https://img.shields.io/badge/Go-1.27-00ADD8?logo=go&logoColor=white)
![Node](https://img.shields.io/badge/Node-22-339933?logo=node.js&logoColor=white)
![Vue](https://img.shields.io/badge/Vue-3.5-42b883?logo=vue.js&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-PostGIS-336791?logo=postgresql&logoColor=white)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)

Fieldline is the system of record for field jobs: installs, construction, splicing, locates and repairs. It follows a job from intake, to dispatch, to the crew in the field, to billing. Job types, workflows and forms are set up in the browser, not in code, so one install can serve many kinds of field work.

![Dispatch board: unscheduled jobs on the left, crews by day on the right](docs/images/dispatch-board.png)

## Contents

- [Features](#features)
- [Screenshots](#screenshots)
- [Quick start](#quick-start)
- [Architecture](#architecture)
- [Versioning and releases](#versioning-and-releases)
- [Documentation](#documentation)
- [Development](#development)
- [License](#license)

## Features

| Area | What it does |
| --- | --- |
| **Dispatch** | Week board by crew, map view, route planning, "needs scheduling" queue sorted by urgency, T&M review |
| **Work orders** | Searchable job list, job pages with history, attachments, comments and printable work orders, CSV import and export |
| **Field app** | Phone-first, works offline and syncs when back online, today's stops in order, check in and finish visits, forms and photos, dark mode |
| **Workflows and forms** | Job types, statuses, transitions, required fields and forms are configured in the admin pages, with a visual workflow editor |
| **SLAs and holds** | Due dates per job type and priority, overdue tracking, holds that pause the clock, reports |
| **People and crews** | Roles (admin, dispatcher, technician), crews and departments |
| **Integrations** | REST API (OpenAPI 3.1), signed outbound webhooks, inbound integrations with field mapping, polling adapters, calendar feeds, email and SMS providers |
| **Operations** | Audit log of every change, background workers, health checks, backups guide, guarded outbound network access |

## Screenshots

| Work orders | Job page |
| --- | --- |
| ![Work orders list](docs/images/work-orders.png) | ![Job page](docs/images/job-page.png) |

| Job drawer on the board | Workflow editor |
| --- | --- |
| ![Job drawer opened from the dispatch board](docs/images/dispatch-drawer.png) | ![Workflow editor](docs/images/workflow-editor.png) |

| Integrations | Outbound webhooks |
| --- | --- |
| ![Integrations admin page](docs/images/integrations.png) | ![Outbound webhooks admin page](docs/images/outbound-webhooks.png) |

<table>
  <tr>
    <th>Field app: today's stops</th>
    <th>Field app: job, dark mode</th>
    <th>Sign in</th>
  </tr>
  <tr>
    <td><img src="docs/images/field-app-phone.png" alt="Field app on a phone showing today's stops" width="260"></td>
    <td><img src="docs/images/field-job-phone-dark.png" alt="Field app job page in dark mode" width="260"></td>
    <td><img src="docs/images/sign-in.png" alt="Sign-in page" width="260"></td>
  </tr>
</table>

## Quick start

Requirements: Go 1.27 or newer, Node.js 22.9 or newer, and podman-compose for the database and file storage.

```bash
npm install              # API tooling and tests
npm run fe:install       # frontend dependencies
cp .env.example .env     # local settings
npm run db:up            # PostgreSQL + PostGIS and storage containers
npm run go:build         # build the frontend and bin/fieldline
npm run serve            # start the server
```

Open http://127.0.0.1:57000 and create the first admin account. The welcome page can load a starter set of departments, job types, workflows and forms that you can change later.

Full steps: [Installation](docs/wiki/installation.md) · [Getting started](docs/wiki/getting-started.md) · [Configuration](docs/wiki/configuration.md)

## Architecture

One Go binary serves the API, the background workers and the built frontend. PostgreSQL with PostGIS holds all state; attachments go to S3-compatible object storage (SeaweedFS in development).

```mermaid
flowchart LR
  subgraph Clients
    D[Dispatch board]
    W[Work orders & admin]
    F[Field app<br/>offline-first]
    X[External systems]
  end
  subgraph Server["fieldline (Go)"]
    API[REST API<br/>OpenAPI 3.1]
    WK[Workers<br/>webhooks, polling, SLA, email]
    WEB[Static frontend<br/>Vue 3 + Vite]
  end
  DB[(PostgreSQL<br/>+ PostGIS)]
  S3[(S3-compatible<br/>storage)]
  D & W & F --> WEB
  D & W & F --> API
  X <-->|webhooks, API, polling| API
  API --> DB
  WK --> DB
  API --> S3
  WK -->|signed webhooks| X
```

| Part | Where |
| --- | --- |
| Go server (`github.com/willgoodson/fieldline`) | `cmd/`, `internal/` (auth, jobs, scheduling, workflow, forms, sla, integrations, webhooks, sync, workers, …) |
| Database migrations | `migrations/` (applied by `internal/db` on startup) |
| API contract | `openapi/` (generated TypeScript types are checked in CI) |
| Frontend (Vue 3, TypeScript, Vite, multi-page) | `frontend/src/pages/`: board, workorders, portal (field app), people, admin, ops, signin, welcome |
| Black-box API and UI tests | `test/` (Vitest + Playwright) |

More: [Architecture](docs/wiki/architecture.md) · [Design](docs/DESIGN.md) · [Security](docs/wiki/security.md)

## Versioning and releases

- **Current version:** 0.2.0 (see `package.json`).
- Fieldline follows [Semantic Versioning](https://semver.org/). Before 1.0, minor versions may include breaking changes; these are called out in the changelog.
- Every release is recorded in [CHANGELOG.md](CHANGELOG.md) using the [Keep a Changelog](https://keepachangelog.com/) format.
- Releases are tagged `vMAJOR.MINOR.PATCH` on `main` and published on the [Releases](https://github.com/willgoodson/fieldline/releases) page.
- Database migrations run on startup and only move forward. Back up before upgrading; see [Operations](docs/wiki/operations.md).

How to cut a release: [Releases and versioning](docs/wiki/releases-and-versioning.md).

## Documentation

The full documentation lives in [`docs/wiki/`](docs/wiki/Home.md) and is published to the [GitHub Wiki](https://github.com/willgoodson/fieldline/wiki).

| For | Start here |
| --- | --- |
| Dispatchers | [Dispatch](docs/wiki/dispatch.md), [Work orders](docs/wiki/work-orders.md) |
| Field techs | [Field app](docs/wiki/field-app.md) |
| Admins | [Admin tasks](docs/wiki/admin-tasks.md), [Workflows and forms](docs/wiki/workflows-and-forms.md), [People and crews](docs/wiki/people-and-crews.md) |
| Integrators | [API](docs/wiki/api.md), [Integrations](docs/wiki/integrations.md) |
| Operators | [Operations](docs/wiki/operations.md), [Configuration](docs/wiki/configuration.md), [Security](docs/wiki/security.md) |
| Contributors | [Development](docs/wiki/development.md), [Architecture](docs/wiki/architecture.md) |

Upgrading from Field JMS: [docs/upgrading.md](docs/upgrading.md).

## Development

```bash
npm run typecheck && npm run fe:typecheck   # TypeScript
go vet ./... && go test ./...               # Go
npm test                                    # API + UI suite (needs db:up and go:build)
```

CI runs all of the above plus `govulncheck` and `npm audit` on every push and pull request. Dependabot keeps Go, npm and Actions dependencies current. See [Development](docs/wiki/development.md).

## License

MIT. See [LICENSE](LICENSE).
