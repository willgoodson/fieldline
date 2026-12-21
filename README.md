# Fieldline

Fieldline is the system of record for field jobs: installs, construction, splicing, locates and repairs. It follows each job from dispatch to the crew in the field to billing. Job types, workflows and forms are set up in the browser, not in code.

- Dispatch board with a map and crew schedule
- Job pages with printable work orders
- Field app for phones that works offline
- Configurable workflows, job types and forms
- SLA tracking, holds and reports
- REST API, webhooks and integrations

Stack: Go, Vue 3 with TypeScript, PostgreSQL with PostGIS, OpenAPI 3.1.

## Quick start

You need Go 1.27 or newer (see `go.mod`), Node.js 22.9 or newer, and podman-compose.

```bash
npm install
npm run fe:install
cp .env.example .env
npm run db:up
npm run go:build
npm run serve
```

Open http://127.0.0.1:57000 and create the first admin account.

The step-by-step guide, including first-run setup and your first job, is in [Getting started](docs/wiki/getting-started.md).

## Documentation

- [User guide](docs/wiki/README.md): daily use, operations and the API
- [Design](docs/DESIGN.md): architecture, data model and rules
- [Upgrading from Field JMS](docs/upgrading.md): renamed settings and containers
- [Handover notes](docs/HANDOFF.md) for maintainers, and the [Changelog](CHANGELOG.md)

## Tests

`npm test` runs the API suite. It needs the database from `npm run db:up` and a binary from `npm run go:build`.

## License

MIT. See [LICENSE](LICENSE).
