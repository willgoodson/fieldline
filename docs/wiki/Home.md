# Fieldline wiki

Fieldline is the system of record for field jobs: installs, construction, splicing, locates and repairs, followed from dispatch to the crew in the field to billing.

Fieldline is one Go binary that serves the web pages, the API and the background workers, on PostgreSQL with PostGIS. Its Vue 3 pages are built into that binary. Job types, workflows and forms are set up in the browser, not in code, and other systems connect through the API, signed webhooks and inbound integrations.

## Who it is for

| Audience | What they do in Fieldline |
|---|---|
| **Dispatchers** | Create jobs, book crews on the board, move bookings, plan routes, review time and materials. |
| **Field technicians** | Work their crew's bookings on a phone, including offline: steps, checklists, forms, photos, notes, time. |
| **Office staff** | Find and update jobs, handle holds and tasks, import jobs from a spreadsheet, print work orders. |
| **Admins** | Set up the company, people, crews, workflows, forms, file storage and outbound destinations. Run backups and upgrades. |
| **Integrators** | Connect other systems: send signed messages in, receive signed webhooks out, read the change feed, call the REST API. |

## Start here

Pick the path for your role. Every page is also listed in the sidebar.

- **Dispatcher:** [Getting started](getting-started.md), then [Dispatch](dispatch.md) and [Work orders](work-orders.md).
- **Field technician:** [Field app](field-app.md). Your admin sets up your sign-in.
- **Office staff:** [Work orders](work-orders.md), then [Dispatch](dispatch.md).
- **Admin, first install:** [Getting started](getting-started.md), [Installation](installation.md), [Configuration](configuration.md), then [People and crews](people-and-crews.md).
- **Admin, running it:** [Admin tasks](admin-tasks.md), [Operations](operations.md), [Security](security.md), [Troubleshooting](troubleshooting.md).
- **Integrator:** [API](api.md), [Integrations](integrations.md), [Operations](operations.md#send-events-to-another-system) for outbound webhooks, [Security](security.md).
- **Developer:** [Architecture](architecture.md), [Development](development.md), [Releases and versioning](releases-and-versioning.md).

## All pages

**Getting started**

- [Getting started](getting-started.md): from a fresh clone to a first job.
- [Installation](installation.md): building the binary, configuration, migrations, seeding, running behind a reverse proxy.

**User guides**

- [Dispatch](dispatch.md): the board, creating jobs, booking crews, routes, time and material review.
- [Work orders](work-orders.md): finding jobs, importing and exporting CSV, the job page.
- [Field app](field-app.md): the phone app for crews, offline use, installing it.
- [People and crews](people-and-crews.md): companies, departments, people, passwords, sign-in codes, crews, calendar links.
- [Workflows and forms](workflows-and-forms.md): workflows, job types, forms, T&M codes.
- [Admin tasks](admin-tasks.md): backups, upgrades, roles and permissions.

**Integrations**

- [Integrations](integrations.md): inbound integrations, mappings, signed messages, pull mode, replay.
- [Integrations roadmap](integrations-roadmap.md): proposed integrations, not built yet.

**Operations**

- [Operations](operations.md): SLA reports, file storage, outbound webhooks, action targets, email, address lookup, backups.
- [Configuration](configuration.md): every environment variable, with its default.
- [Security](security.md): sign-in, roles, encrypted secrets, outbound network rules, signed webhooks, rate limits, the event log.

**Developers**

- [API](api.md): service clients, tokens, retries, webhooks, the change feed.
- [Architecture](architecture.md): how the parts fit together.
- [Development](development.md): repository map, local checks, test suites, CI, changing the API.
- [Releases and versioning](releases-and-versioning.md): SemVer, the changelog, cutting a release.

**Reference**

- [Decisions and known gaps](decisions-and-known-gaps.md): decisions made, what is not finished, ideas for later.
- [Troubleshooting](troubleshooting.md): common problems and what to do.
- [Glossary](glossary.md): the terms Fieldline uses.

## Related pages

- [Getting started](getting-started.md)
- [Installation](installation.md)
- [Configuration](configuration.md)
- [Security](security.md)
- [Architecture](architecture.md)
- [Glossary](glossary.md)
- [Design](../DESIGN.md) for the full design, and [Upgrading from Field JMS](../upgrading.md) for renamed settings
