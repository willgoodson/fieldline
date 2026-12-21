# Changelog

All notable changes to Fieldline are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## [1.0.0] – 2026-12-21

First stable release. From here on, the REST API (`openapi/openapi.json`), webhook and event payloads, and the environment variables follow [Semantic Versioning](https://semver.org/): an incompatible change needs a new major version. See [Releases and versioning](docs/wiki/releases-and-versioning.md#what-the-version-covers).

Upgrading from 0.2.0 needs no migration and no setting change. See [upgrading](docs/upgrading.md#from-020-to-100).

### Added

- Documentation as a GitHub Wiki, published from `docs/wiki/` on every change, and a README with screenshots.
- Releases are tagged and published on GitHub by CI when the version changes on `main`.
- `FIELDLINE_TRUSTED_PROXIES`: behind a listed reverse proxy, sign-in rate limits count each client's address from `X-Forwarded-For` instead of the proxy's.

### Changed

- Failed `client_credentials` sign-ins are rate limited: 30 failures per address per 15 minutes, after which that address waits. Successful sign-ins do not count.
- The geocoder's User-Agent carries the release version.
- `.env.example` shows the real `FTP_DIR` default (`/`).
- CI also runs the file storage tests against S3-compatible storage, and no longer fails at random when a test port is taken.

## [0.2.0] – 2026-12-21

### Added

- Dispatch board with schedule and map views, a tabbed job drawer, and crew bookings that warn on overlaps. Workflow steps can run when a crew is booked.
- Address suggestions in Create job, and a dropped map pin fills in the address. Served by the server through US Census, Photon and Nominatim.
- Printable work orders with every task and the job's notes; the work order page is split into tabs.
- Field app with one next step per job, tabs for job details, an offline bar, upload progress and sign-in with a code.
- First-run setup creates the organization and the first admin. People sign in with a login name and password.
- File storage that can be local disk (the default), S3-compatible storage or FTP/FTPS, set up in Operations. Uploads are checked by content as the bytes arrive.
- CSV job import with a dry run, matched by job number or external ref, and a CSV export that imports back.
- Inbound integrations as configurable mappings, with templates for BSS, 811 one-call and GIS, a message log with replay, and a test-a-message tab.
- Inbound integrations that check a URL on a schedule (pull mode), with JSON or CSV answers and a test fetch.
- Webhook and action target presets for chat, paging, SMS, push, automation tools and generic APIs, with a payload preview.
- Email delivery through an SMTP server set up in Operations, for `mailto:` destinations.
- Read-only calendar feeds of bookings for crews, people and departments, with links that can be rotated.
- Credentials for webhooks and action targets: bearer token, HTTP Basic, an API key header, or a secret used in the body.
- Continuous integration: vet, unit tests, typechecks, the embedded build and the API suite on PostGIS.
- Frontend UI rules for contributors (`.claude/skills/frontend-ui-ux`), and a user guide in `docs/wiki`.

### Changed

- Renamed from Field JMS to Fieldline. Settings are `FIELDLINE_*` (the `JMS_*` names still work), and browser data moves on first load. See [upgrading](docs/upgrading.md).
- The CloudEvents `source` and problem type URLs changed to `fieldline`. Receivers that check `source` must accept `/fieldline`.
- The inbound adapters for BSS, 811 and GIS became templates. Stored integrations are converted by migration 011. Pushed messages sent to a polling integration are refused with 409.
- Cancelling a job cancels its bookings that have not started. A crew already on site is left alone.
- The people page moved from `/setup/` to `/people/`. `/setup` is now only the first-run API.
- Office pages use calmer defaults, with secondary actions under More. The board shows job type and department names.
- Shared design tokens, accessible contrast in both themes, and reduced-motion support.

### Security

- Outbound connections (webhooks, action targets, URL checks, email and storage) refuse link-local and cloud metadata addresses. The check runs on every connection and redirect. Loopback and private networks can be blocked with `FIELDLINE_OUTBOUND_PRIVATE=block`, with `FIELDLINE_OUTBOUND_ALLOW` for exceptions.
- Stored credentials for webhooks, action targets, email and file storage are encrypted. They are shown only masked, and never in previews, test results or logs.
- An `Authorization` header in a webhook template is refused. Such headers move into encrypted credentials.
- Refresh tokens rotate, and reusing a replaced token ends the whole sign-in. Sign-in codes are one-time and lock after 5 wrong tries. Sign-in attempts are rate limited per IP.
- Inbound messages are signed (Standard Webhooks) and are not run twice for the same `webhook-id`.
- Department leads can no longer book, move or cancel crews on other departments' jobs. The server enforces this.
- CI runs govulncheck and npm audit. Dependabot covers Go, npm and GitHub Actions.
