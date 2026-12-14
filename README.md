# Fieldline

Fieldline tracks field work (installs, construction, splicing, locates and repairs) across every team that touches a job, from dispatch to the crew in the field to billing. Job types, workflows and forms are configured in the browser, so it isn't tied to one kind of work.

## Features

- Dispatch board with a map and crew schedule
- Job search and a full job page with printable work orders
- Field app for phones that works offline
- Configurable workflows, job types and forms
- Holds, SLA tracking and reports
- Projects with dependencies between jobs
- Photos and documents on every job
- REST API, webhooks and integrations
- Light and dark themes

## Stack

Go, Vue 3 with TypeScript, PostgreSQL with PostGIS, OpenAPI 3.1.

## Run it

Requires Go, Node 22+ and podman-compose.

```bash
npm install && npm run fe:install
cp .env.example .env
npm run db:up
npm run go:build
npm run serve
```

Open http://127.0.0.1:57000 and create the admin account. Tests: `npm test`.

User guide: [docs/wiki](docs/wiki/README.md)

Upgrading from Field JMS: [docs/upgrading.md](docs/upgrading.md)

## License

MIT
