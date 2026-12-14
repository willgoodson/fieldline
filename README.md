# Fieldline

**One place to answer "where is this job?" for field work.**

Field work such as fiber installs, construction, splicing, locates and outage repair passes through many hands: engineering, permitting, dispatch, crews in the field, contractors, QA and billing. Each team tends to track it in its own spreadsheet or tool. Fieldline is the shared system of record for those jobs: every job has one status, one owner at a time, and a full history of what happened and who did it.

It was built with a fiber utility in mind, but nothing is hard-wired to fiber. Job types, workflows and forms are all set up from the admin pages.

## Who uses it

| | |
|---|---|
| **Dispatchers** | A live board and map of every job. Create jobs from a call, book crews by dragging, and approve time and materials. |
| **Office staff** | Search any job by number, address or an outside system's ID, open a full job page, and print a work order. |
| **Field techs** | A phone app that shows what to do next, a checklist, photos and forms. It keeps working with no signal and catches up when it reconnects. |
| **Contractors** | The same field app, limited to their own company's work. |
| **Admins** | Workflows, job types, forms, people, crews, and integrations, all edited from the browser. |

## What it does

- **Workflows you configure, not code.** Each job type moves through stages owned by different departments. Rules decide when a job may move on, for example "three photos and a light-level reading before QA". Actions run when it does, such as creating tasks, putting a job on hold or notifying a team.
- **Work in the field, offline.** Techs get today's stops on a map, tick off checklists, take GPS-tagged photos, and fill in test sheets. Anything done without signal is queued on the phone and sent later.
- **Holds and SLAs.** Jobs waiting on a permit, an 811 locate or the customer are put on hold, and their deadline clock pauses. Reports show what is overdue or at risk.
- **Projects.** Large builds are split into child jobs with dependencies between departments, so splicing can't start before construction is finished.
- **Built to connect.** A documented REST API, signed webhooks, a change feed, and ready-made adapters for order, 811 and GIS systems. Every change is recorded with who made it and where it came from.
- **Light and dark themes** on every page.

## How it's built

- **One Go binary** serves the API, the web pages and the background workers.
- **Vue 3 + TypeScript** pages, built into that binary.
- **PostgreSQL with PostGIS** for data and maps, and S3-compatible storage for photos.
- **An OpenAPI 3.1 contract.** The server checks every request against it, and the API browser at `/docs/` displays it.
- **Tests:** Go unit tests plus an end-to-end suite that drives the real server through its API.

More detail on the design is in [docs/DESIGN.md](docs/DESIGN.md).

## Try it locally

You need Go, Node 22+ and podman-compose.

```bash
npm install && npm run fe:install
cp .env.example .env
npm run db:up         # Postgres and photo storage
npm run go:build      # builds the pages and the server
npm run db:seed       # sample departments, job types and workflows
npm run serve         # http://127.0.0.1:57000
npm run demo          # optional, in another terminal: sample crews, logins and jobs
```

Then open `/board/`, `/workorders/`, `/portal/` or `/admin/`, or browse the API at `/docs/`. The demo writes its logins to `.demo-credentials.json`. Run the tests with `npm test`.

## License

MIT. See [LICENSE](LICENSE).
