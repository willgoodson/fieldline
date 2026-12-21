# Decisions and known gaps

Decisions and known gaps records the choices already made and why, what is not finished or not tested, and the ideas parked for later.

Read this before you change behaviour that someone may have chosen on purpose. The reasons are given so you can judge whether they still hold.

## Decisions made

- **Failed polled messages are not retried automatically.** The poller treats any message id already in the log as seen, failed rows included (`seenIDs` in `internal/integrations/poll.go`). A failed item is replayed by hand, with **Replay** or **Replay all failed…**, after the cause is fixed. *Why:* a replay runs the same mapping on the same data, so a retry without a fix fails again. See [Integrations: message log and replay](integrations.md#message-log-and-replay).

- **A webhook saved with a link-local or metadata IP-literal URL can't be edited until its URL is changed.** Every save checks the URL that will be used. When a request doesn't send a new URL, the stored one is checked (`internal/webhooks/routes.go`), so edits fail with `422 blocked_url`. *Why:* a stored address gets no exemption from the outbound rules.

- **Outbound requests to private and loopback addresses are allowed by default.** `FIELDLINE_OUTBOUND_PRIVATE=block` refuses them, and `FIELDLINE_OUTBOUND_ALLOW` lists exceptions. Link-local and cloud metadata addresses are always refused, and the allow list can't open them. *Why:* self-hosted installs often reach systems on their own network, and metadata services hand out cloud credentials. See [Outbound network safety](operations.md#outbound-network-safety).

- **The event log is append-only.** The trigger `events_no_update` (migration 001) refuses every `UPDATE` and `DELETE`. *Why:* the audit trail and the change feed depend on it. See [Security: event log](security.md#append-only-event-log).

- **CSV import matches by job number or external ref, and a job number never creates a job.** A row whose number matches no job is rejected (`invalid_row`, "there is no job …"). A row with an external ref and no number creates the job if the ref is new. *Why:* Fieldline assigns job numbers, so a file can't know one in advance. See [Work orders: import](work-orders.md#import-jobs-from-a-spreadsheet).

- **Cancelling a job cancels its unstarted bookings.** Bookings that are `scheduled` or `en_route` become `cancelled`. A crew that is `on_site` is left alone, and closes the visit itself (the `jobs.OnCancelled` hook in `internal/scheduling`). *Why:* a cancelled job should leave the crew calendar, the board and the calendar feeds.

- **People have no email field.** Email goes only to `mailto:` addresses on webhook subscriptions and action targets, set up once by an admin. No reason for this is recorded in the repository.

- **Storage and mail credentials are sealed, not just masked.** They are encrypted with keys derived from the token secret, so a database dump alone does not reveal them. *Why:* Fieldline must send them later, so they cannot be hashed. See [Security: encrypted secrets](security.md#encrypted-secrets).

## Known gaps

These are not built, not tested, or known to behave in a way that matters. Check them before you rely on the feature.

- **Provider presets were not tested against the real services:** PagerDuty, Opsgenie, Twilio SMS, ntfy and Mattermost. Opsgenie's end of life has been announced. Use **Send test event** before relying on any of them. See [Operations: presets](operations.md#presets).

- **Address lookup (geocoding) was not tested live.** The three services are used as documented in [Operations](operations.md#address-lookup). The public services have usage policies and rate limits, which apply per server process.

- **The event log and the integration message log grow without limit.** Nothing deletes from them. See [Data growth](operations.md#data-growth) for the size check and the careful way to archive.

- **The S3 storage test mode (`TEST_STORAGE=s3`) is not run in CI.** CI runs the local-disk mode only. See [Configuration: test settings](configuration.md#test-settings).

- **With `HTTPS_PROXY` set, the proxy resolves host names itself.** Fieldline's address checks apply to what it resolves, so the proxy has to apply its own rules. See [Outbound network safety](operations.md#outbound-network-safety).

- **Inbound integration and webhook signing secrets are encrypted** with the token secret. Changing `FIELDLINE_TOKEN_SECRET` makes them unreadable until rotated or recreated. See [The token secret](operations.md#the-token-secret).

- **Sign-in limits count the connection's address, not the client's.** The server does not read `X-Forwarded-For`, so behind one reverse proxy all users share one set of limits. See [Installation: reverse proxy](installation.md#8-run-behind-a-reverse-proxy) and [Security: rate limits](security.md#rate-limits-on-sign-in).

- **The client ID and secret sign-in is not rate limited.** The `client_credentials` grant has no per-address limit in this version, unlike password, code and refresh sign-in.

- **Rate limits are in memory.** Each server process counts on its own. Several processes need a shared limiter to enforce one limit.

- **The geocoder's user-agent string names version 0.1.** It is written into `internal/geocode/geocode.go` and does not follow `package.json`. See [Releases and versioning](releases-and-versioning.md).

- **There are no git tags yet.** Releases are recorded in the changelog and in `package.json`, but no `vX.Y.Z` tag exists in the repository. See [Cutting a release](releases-and-versioning.md#cutting-a-release).

- **Event writing is serialized** by an advisory lock. This is ample for field volumes, and it is a limit if write volume grows a lot.

- **An external ref links to one job.** A GIS feature shared by many jobs needs a per-job ID.

- **Not built:** single sign-on through OIDC (the schema has room for it), a review inbox, board capacity and time off, manager reports, a project view on the board, business-hour SLAs (SLAs are wall-clock hours), and a scheduled warehouse loader.

## Ideas for later

- A customer status or appointment link: a public page that shows a job's status and booked window, with no sign-in.
- A scheduled CSV export to S3 or FTP.
- Email-to-job: create or update a job from an inbound email.
- Two-way calendar sync. Calendar feeds are read-only today.
- An audit-log viewer on top of the event log.

The [Integrations roadmap](integrations-roadmap.md) has the larger proposals, such as SMS, ERP push, OIDC sign-in and map layers.

## Related pages

- [Operations](operations.md): the settings and behaviour behind most of these items.
- [Security](security.md): the rules that the decisions protect.
- [Integrations roadmap](integrations-roadmap.md): proposals, not built yet.
- [Troubleshooting](troubleshooting.md): what to do when a known gap bites.
- [Design](../DESIGN.md#limits): the design's own list of limits and the "not built" items.
