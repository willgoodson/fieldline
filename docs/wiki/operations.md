# Operations

Operations is the page for SLA reports, inbound and outbound integrations, action targets, email, file storage, and the settings behind them.

![Outbound webhooks](../images/outbound-webhooks.png)

The Operations page is at `/ops/`. Each tab needs a permission, and a tab you lack is hidden. Contractors can't use this page.

| Tab | Permission | Use it to |
|---|---|---|
| **SLA** | `reports:read` | See jobs at risk and stage performance |
| **Inbound integrations** | `integrations:manage` | Receive signed messages from other systems |
| **Outbound webhooks** | `webhooks:manage` | Send events to other systems |
| **Action targets** | `admin:config` | Say where workflow send and notify steps deliver |
| **File storage** | `admin:config` | Choose where photos and documents are kept |

**Refresh** (top right) reloads the open tab.

## Server commands

Run these from the repository folder. Each reads `.env`.

| Command | What it does |
|---|---|
| `npm run db:up` | Starts PostgreSQL and the dev file store (podman-compose). |
| `npm run db:down` | Stops them. Data is kept in volumes. |
| `npm run go:build` | Builds the web pages and `bin/fieldline`. Rebuild after code changes. |
| `npm run serve` | Applies migrations, then runs the server. |
| `npm run db:migrate` | Applies pending migrations without starting the server. |
| `npm run db:seed` | Loads the fiber starter set from the command line. Add `-- --upgrade-workflows` to publish changed seeded workflows as new versions. |
| `npm run client:create -- --name NAME` | Creates a service client. See [API](api.md#create-a-service-client). |

## Settings

Settings come from the environment (`.env`). Set them before the first start.

| Setting | Default | Purpose |
|---|---|---|
| `DATABASE_URL` | (required) | PostgreSQL connection string. |
| `FIELDLINE_TOKEN_SECRET` | (required) | Signs access tokens. Use at least 32 random characters outside local development. It also derives the keys that encrypt saved credentials. Read [The token secret](#the-token-secret) before you change it. |
| `FIELDLINE_HOST` | `127.0.0.1` | Address to listen on. |
| `FIELDLINE_PORT` | `57000` | Port to listen on. Must be between 57000 and 57500. |
| `FIELDLINE_TOKEN_TTL_SECONDS` | `3600` | Lifetime of an access token. |
| `FIELDLINE_REFRESH_TTL_DAYS` | `30` | How long a signed-in device stays signed in. Each refresh extends it. |
| `FIELDLINE_RUN_WORKERS` | `true` | Set to `false` to run the API only. Without workers, nothing in this process delivers webhooks, relays events or sends SLA alerts. |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` or `silent`. Logs are JSON lines on standard output. |
| `FIELDLINE_STORAGE` | `local`, or `s3` if `S3_ENDPOINT` and `S3_BUCKET` are set | File storage back-end on the first start. Later changes are made in **File storage**. |
| `FIELDLINE_FILES_DIR` | `./data/files` | Folder for local file storage. |
| `FIELDLINE_PUBLIC_URL` | (empty) | Makes upload and download links absolute. |
| `FIELDLINE_GEOCODE_COUNTRY` | `US` | Country for address lookup. See [Address lookup](#address-lookup). |
| `FIELDLINE_OUTBOUND_PRIVATE` | `allow` | `block` stops webhooks, action targets, URL checks, email and file storage from connecting to loopback and private networks. See [Outbound network safety](#outbound-network-safety). |
| `FIELDLINE_OUTBOUND_ALLOW` | (empty) | Hosts and networks that stay reachable when private networks are blocked. See [Outbound network safety](#outbound-network-safety). |

The `S3_*` and `FTP_*` settings set up file storage on the first start. See `.env.example` for the full list.

Older `JMS_*` names still work and log a warning. See [Upgrading](../upgrading.md).

## Backups and restore

Back up the database and the file storage at the same time, and keep a copy of `.env`. [Admin tasks](admin-tasks.md) has the full steps.

```bash
pg_dump "$DATABASE_URL" -Fc -f fieldline.dump
pg_restore --list fieldline.dump > /dev/null && echo "dump is readable"
pg_restore --clean --if-exists -d "$DATABASE_URL" fieldline.dump
```

- The dump includes PostGIS. The server you restore into needs the PostGIS extension installed, and the role that restores
  must be allowed to create it. The `postgis/postgis` image has it.
- Stop the server before you restore. Restore the files to the same place they came from, and keep the same
  `FIELDLINE_TOKEN_SECRET`.
- File storage: for local disk, copy `FIELDLINE_FILES_DIR`. For S3-compatible storage, back up the bucket with your
  provider's tools. For FTP or FTPS, copy the folder on the FTP server. Back up every back-end in use, including any you
  switched away from.

## The token secret

`FIELDLINE_TOKEN_SECRET` is turned into several separate keys, one per use. Each key is derived with a label, so one use
can't read another's data.

| Used for | If the secret changes |
|---|---|
| Access tokens | Issued access tokens stop working. A device with a refresh token gets a new one on its next refresh, so people normally stay signed in. |
| Sign-in codes | Codes are stored as a keyed hash. Unused codes stop working; issue new ones. |
| File storage credentials | Can't be read. Enter them again under **File storage**. Signed upload and download links issued earlier stop working; they are short-lived anyway. |
| SMTP password | Can't be read. Enter it again under **Email**. |
| Webhook and action target credentials | Can't be read. Open **Edit…** and enter them again. |
| Integration polling credentials | Can't be read. Open **Edit…** and enter them again. |
| Calendar feed links | Existing links keep working, because the server checks a hash of each token. The stored copy can't be read, so a link can't be shown again. Rotate the feed to get a new link. |

A sealed value that can't be read fails with `stored credentials cannot be decrypted (the server's token secret changed); enter them again`.

Inbound integration signing secrets (`integrations.inbound_secret`) and webhook signing secrets are now encrypted with the
token secret too. Plain-text values from older versions are sealed at start. After a token secret change, inbound pushes are
refused until you use **Rotate secret…**, and deliveries fail with a readable cause until the webhook is recreated.

There is no rotation command and no fallback to an old value. Treat the secret as fixed once it is set. To change it:

1. Back up the database and the files.
2. Change `FIELDLINE_TOKEN_SECRET` in `.env`, then restart the server.
3. Enter again the credentials listed above.

## Data growth

Nothing deletes rows from the event log (`events`) or the integration message log (`integration_messages`). Both grow for as
long as the server runs. The background cleanup removes only idempotency keys and abandoned uploads (see [Background work](#background-work)).

Check their size:

```sql
SELECT relname AS table_name,
       pg_size_pretty(pg_total_relation_size(relid)) AS total_size,
       n_live_tup AS approx_rows
FROM pg_stat_user_tables
WHERE relname IN ('events', 'integration_messages');
```

`n_live_tup` is an estimate. For an exact count, run `SELECT count(*) FROM events;`, which can be slow on a large table.

- **`events` is append-only by design.** The trigger `events_no_update` refuses every `UPDATE` and `DELETE`. The job
  history, the change feed (`GET /events`), the warehouse export and the webhook relay all read it. Archiving is a
  database-administrator task. Back up first. Remove only events that the outbox relay has already passed and that no job
  history or export still needs. In a maintenance window, with the server stopped: copy the rows out (for example with
  `COPY`), run `ALTER TABLE events DISABLE TRIGGER events_no_update`, delete the rows, run
  `ALTER TABLE events ENABLE TRIGGER events_no_update`, and check that the trigger is enabled before you start the server.
  Don't drop the trigger.
- **`integration_messages` has no trigger.** Its `message_id` stops a repeated message from running twice and stops a
  polled item from being taken again. Delete only rows older than any time a sender could resend in. If a row is
  deleted and its message is sent again, it runs again. Keep failed rows you may still want to replay.

## Outbound network safety

Admins choose where Fieldline connects to: webhook and action target URLs, the URLs that inbound integrations check,
the mail server, and S3 or FTP file storage. So that such a setting (or a stolen admin token) can't be used to reach
the server's own cloud credentials or other places it should not, every one of these connections is checked when it
is made, on the address actually connected to. A host name that resolves to a refused address is refused too, as is a
redirect to one.

Always refused, whatever the settings:

- link-local addresses, `169.254.0.0/16` and `fe80::/10`, where cloud metadata services answer (169.254.169.254);
- the cloud metadata addresses `fd00:ec2::254` and `100.100.100.200`;
- "this network" (`0.0.0.0/8`, `::`), multicast, broadcast and other reserved or documentation ranges;
- the same addresses written as IPv4-mapped IPv6 (`::ffff:169.254.169.254`) or NAT64 (`64:ff9b::…`).

Loopback (`127.0.0.0/8`, `::1`) and private networks (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`,
`100.64.0.0/10`, `fc00::/7`) are allowed by default, because self-hosted installs often integrate with systems on
their own network. To refuse them, set `FIELDLINE_OUTBOUND_PRIVATE=block`. Then list the internal systems Fieldline
may still reach in `FIELDLINE_OUTBOUND_ALLOW`, separated by commas: IP addresses, CIDR ranges and host names
(`*.corp.example` also matches its subdomains), for example
`FIELDLINE_OUTBOUND_ALLOW=10.20.0.0/16,mail.corp.example,*.erp.corp.example`. The allow list never opens the
always-refused ranges. With `block`, remember the dev object store and the test FTP server on `127.0.0.1` need an
entry too.

A refused connection fails like any other, with the reason in words in the delivery log, the integration's last
check or the storage test, for example: `Blocked: example.internal resolves to 169.254.169.254, a link-local address
(cloud metadata). Fieldline does not send to link-local addresses.` As a hint when saving, a URL or mail server whose
host is a refused IP literal answers 422 (`blocked_url`, `blocked_host`, or a problem on the integration's URL). Host
names are not looked up when saving.

Webhook and action deliveries never follow redirects. URL checks of inbound integrations follow at most 3, each checked
the same way. When an HTTP proxy is set in the server's environment (`HTTPS_PROXY`), Fieldline checks what the target
resolves to before handing the request to the proxy; the proxy should apply its own rules as well.

## Health checks

| Endpoint | Answers |
|---|---|
| `GET /health` | `200` with `{"status":"ok"}` while the process runs. |
| `GET /ready` | `200` when the database answers. `503` otherwise. |

Use `/ready` for load balancer checks. Use `/health` to check that the process is up.

## Background work

When `FIELDLINE_RUN_WORKERS` is `true` (the default), the server process also runs:

- the outbox relay, which queues each new event for every matching webhook subscription and action target
- webhook delivery, with retries
- SLA breach checks, every 30 seconds
- cleanup every 10 minutes: idempotency keys and uploads started but never finished, after 24 hours

Failed webhook deliveries are retried in the background. Deliveries that run out of retries are "dead". **Retry dead deliveries** on a subscription sends them again.

## Address lookup

The **Create job** dialog suggests addresses as you type. Suggestions come from the server, which asks public services on the dispatcher's behalf. The browser never contacts them directly.

| Endpoint | Used for | Needs |
|---|---|---|
| `GET /geocode?q=…&lat=…&lon=…` | Address suggestions. Text must be at least 3 characters. `lat` and `lon` rank results near the map. | `jobs:write` |
| `GET /geocode/reverse?lat=…&lon=…` | The address nearest a point, for a pin dropped on the map. Returns `item: null` when nothing is near. | `jobs:write` |

The services used:

| Service | Host | Used for | Rate limit |
|---|---|---|---|
| US Census Geocoder | `geocoding.geo.census.gov` | Exact house-number matches. Only for US searches that start with a house number. | 5 requests/s |
| Photon (OpenStreetMap) | `photon.komoot.io` | Matches partial text. | 5 requests/s |
| Nominatim (OpenStreetMap) | `nominatim.openstreetmap.org` | Address at a point (reverse lookup). | 1 request/s |

What to know before you rely on it:

- **Outbound internet access is required.** The server must reach the three hosts over HTTPS. If it can't, the dialog shows fewer or no suggestions. The lookup doesn't show an error.
- **The text is sent to these services.** Typed addresses leave your network. Tell your users if that matters to you.
- **The public services have usage policies.** Check them before you run a busy install. The server identifies itself as `Fieldline/0.1 (self-hosted field job management)` and sends no contact address. For heavy use, run your own geocoder and point the code at it.
- **Rate limits are per server process.** Each process has its own limits in memory. Several processes send the public services the sum of their requests.
- **Waiting is capped.** If a source's next free slot is more than 2 seconds away, the server skips that source for the request. Each upstream call has a 5-second timeout.
- **Results are cached.** Successful answers are kept in memory for 24 hours, up to 1000 entries. Failed lookups are not cached. The cache is cleared on restart.
- **Country filter.** Results outside `FIELDLINE_GEOCODE_COUNTRY` are dropped. Census lookups run only when the country is `US`.

## Watch SLAs

The **SLA** tab re-reads itself every 60 seconds while the page is visible.

**Due soon or overdue** lists open work whose stage SLA runs out in the window. Pick **Within** 2 h, 8 h, 24 h or 3 days. Most urgent is first. Jobs on hold have a stopped clock and are listed last. Stages, departments and priorities show their names, not keys. Select a job number to open it on the board.

**Performance** summarizes finished stage stints. Pick **Last** 7, 30 or 90 days, and group **by** department, stage or job type (shown by name). Columns are stints, breached, breach rate, median working time, 90th percentile and average on hold.

- Working time leaves out time on hold.
- Breach rate counts only stages that have an SLA.

An SLA is set per stage, in hours. See [Workflows and forms](workflows-and-forms.md).

## Choose file storage

The **File storage** tab sets where new photos and documents are kept. Files saved earlier stay where they are and remain available after a switch.

1. Open **File storage**.
2. Under **Store new files in**, pick a back-end.
3. Fill in its settings.
4. Select **Test connection**.
5. Select **Save changes**.

**Test connection** writes, reads back and deletes a small file. Saving a different back-end runs the same test first. Credentials are stored encrypted and are never shown again.

### Local disk

The server keeps files in a folder. Set **Folder on the server**, for example `./data/files`. Files go through the server.

### S3-compatible

For AWS S3, MinIO, SeaweedFS, Cloudflare R2 and similar. Phones and browsers upload straight to the bucket with short-lived links.

- Set **Endpoint**, **Bucket**, **Access key ID**, **Secret access key**, **Region** and **Link lifetime (seconds)**.
- Set **Public endpoint** only if browsers reach the bucket at a different address.
- Tick **Path-style addressing** for MinIO, SeaweedFS and most self-hosted servers.
- The bucket needs a CORS rule that allows PUT from the app's address.

### FTP / FTPS

The server streams every upload and download.

- Set **Host**, **Port**, **User**, **Password** and **Folder**.
- Pick **Encryption**: **None (plain FTP)**, **FTPS, explicit (AUTH TLS)** or **FTPS, implicit (TLS port)**.
- Tick **Accept a self-signed certificate** only if your server needs it.

**Accepted photos and documents** lists each type and its size limit. The server checks each file's content, not only its name.

## Receive work from another system

An inbound integration lets a system such as a CRM, 811 center or GIS send signed messages that create and change
jobs. Start from a template or a blank mapping, map each message type to steps such as **Create or update job**,
**Add hold** or **Run workflow step**, and test a sample message before you save. See
[Inbound integrations](integrations.md).

## Send events to another system

A webhook subscription pushes events to a URL.

1. Open **Outbound webhooks**.
2. Select **Add subscription…**.
3. Optional: in **Start from a template**, pick a receiver (see [Presets](#presets)). This fills in the name, suggested event types and a payload template, and the URL when it is the same for everyone. Otherwise the URL box shows what the receiver's URL looks like.
4. Enter a **Name** and a **URL**. If the preset needs credentials, a **Credentials** section asks for them (see [Store credentials for an API](#store-credentials-for-an-api)). For a receiver without a preset, select **Add credentials…**.
5. In **Event types**, enter types separated by commas, such as `job.*, task.completed`. Or open **Pick from the list**: events are grouped by what they are about (job, task, hold…), each with a plain name and its type, and **Filter** narrows the list (try `hold` or `completed`). Each group's **all** box picks the whole prefix, such as `job.*`. `*` matches everything.
6. Under **Payload**, keep the CloudEvent default, or pick a transform. Transform config is JSON.
7. Optional: select **Preview payload** to see what would be sent for the newest matching event. Nothing is sent.
8. Select **Add subscription**.
9. Copy the signing secret. It is shown once.

On a subscription: **Send test event**, **Edit subscription…**, **Pause subscription**, **Resume subscription**, **Delete subscription…** and **Retry dead deliveries**. The card shows delivery health. A test's outcome appears under the buttons, with **What was sent** for the body.

A failed delivery says why, in words, both after a test and in the list of dead deliveries:

| You see | What it means |
|---|---|
| `HTTP 500 Internal Server Error: …` | The receiver answered with an error status. The start of its answer follows. |
| `Connection refused by host:port` | Nothing is listening there: a wrong port, or the receiver is down. |
| `DNS lookup failed: the host name … does not exist` | The host name is misspelt or not public. |
| `Timed out: no answer from host within 10 s` | The receiver was too slow, or a firewall drops the traffic. |
| `TLS error: …` | The receiver's certificate is not trusted (self-signed, expired, wrong name), or the URL says https for a plain http server. |

The dialogs check what you type before saving and show what to fix under each field.

Deliveries are signed with Standard Webhooks headers and retried. Receivers should de-duplicate on `webhook-id`. See [API](api.md#receive-webhooks).

### Presets

Presets are templates, not separate integrations: each one fills in a URL, the credential the receiver needs and a `template.v1` payload, and everything stays editable. Nothing remembers which preset you started from.

| Group | Preset | URL | Credentials | Notes |
|---|---|---|---|---|
| Chat | Slack, Microsoft Teams, Google Chat, Discord, Mattermost | The channel's incoming webhook URL | None (the URL is the secret) | Teams uses a Workflows webhook. Mattermost takes Slack-style Markdown. |
| Alerting and paging | PagerDuty | `https://events.pagerduty.com/v2/enqueue` | **Integration key** of an Events API v2 integration, stored as a secret and sent in the body as `routing_key` | Triggers an alert. Repeats for the same job and event type share a `dedup_key`, so they group into one alert. |
| Alerting and paging | Opsgenie | `https://api.opsgenie.com/v2/alerts` (EU: `https://api.eu.opsgenie.com/v2/alerts`) | **API key** of an API integration, sent as `Authorization: GenieKey …` | Creates a P3 alert. Atlassian has announced the end of Opsgenie; the preset works as long as the API does. |
| SMS, push and email | Twilio SMS | `https://api.twilio.com/2010-04-01/Accounts/<Account SID>/Messages.json` | **Account SID** and **Auth token** (HTTP Basic) | Form-encoded body. Set `To` and `From` (E.164, like `+15551234567`) in the template. |
| SMS, push and email | ntfy push | `https://ntfy.sh/` or your own server | Optional **access token** (Bearer) | JSON publish. Set `topic` in the template. |
| SMS, push and email | Email | `mailto:` addresses | None | Through the SMTP server in **Email**. |
| Automation | Automation platform (Zapier, Make, n8n, Power Automate…) | The tool's webhook trigger URL | None, or **Add credentials…** if the trigger checks a header | Flat fields that any tool can map. Replaces the separate Zapier, Make and n8n presets, which sent the same thing. |
| Developer | Generic JSON | Your receiver | None; verify the Standard Webhooks signature | The event, summary, link and job. |
| Developer | Generic REST API (Bearer token) | The API's endpoint | **Token**, sent as `Authorization: Bearer …` | Change the body to what the API expects. |

These presets follow the providers' public docs but were not tested against the live services, so use **Send test event** before relying on one.

The payload shapes follow each provider's public API documentation, with only common fields. Check a new receiver with **Send test event** before relying on it.

## Store credentials for an API

Many APIs want a key before they accept a request. Give it under **Credentials**, not in the template: credentials are stored encrypted, and the API and the screens show only that they are set and their last 4 characters (`Set · ends in 1234`). They never appear in previews, test results, delivery errors or logs; if a receiver repeats a key in its error answer, Fieldline replaces it with `••••••`.

| Kind | Sent as | For |
|---|---|---|
| Bearer token | `Authorization: Bearer <token>` | Most REST APIs, ntfy |
| User name and password (HTTP Basic) | `Authorization: Basic …` | Twilio (Account SID and Auth token) and older APIs |
| API key in a header | `<header>: [<prefix> ]<key>`, such as `Authorization: GenieKey <key>` or `X-Api-Key: <key>` | Opsgenie, APIs with their own key header |
| Secret the template uses | Wherever the template puts `{{ secret }}` | APIs that want the key in the body, such as PagerDuty's `routing_key` |

- To change saved credentials, open **Edit…**, select **Replace** and enter the new values. **Remove** deletes them when you save.
- An `Authorization` header typed into the template's `headers` is refused, with a pointer to **Credentials**. Templates from before this change that had one were moved into encrypted credentials when the server started.
- Email (`mailto:`) destinations take no credentials.
- Credentials are encrypted with a key derived from `FIELDLINE_TOKEN_SECRET`. If that secret changes, deliveries fail with "stored credentials cannot be decrypted" until you enter the credentials again.
- API: `auth` on `POST /webhooks`, `PATCH /webhooks/{id}` and `PUT /action-targets/{key}`, such as `{"type": "bearer", "token": "…"}`, `{"type": "basic", "username": "…", "password": "…"}`, `{"type": "header", "name": "Authorization", "prefix": "GenieKey", "value": "…"}` or `{"type": "secret", "value": "…"}`. Leave `auth` out to keep the saved credentials, or send `null` to remove them. Reads return only `type`, `name`, `prefix`, `last4` and `usernameLast4`.

## Set up action targets

Workflows name a target by key in their **Send to…** and **Notify people** actions. A target says where that key delivers.

1. Open **Action targets**.
2. Select **Add target…**.
3. Optional: pick a receiver in **Start from a template**, such as a chat room, PagerDuty or Twilio SMS (see [Presets](#presets)).
4. Enter the **Key** that workflows use (lowercase letters, digits, `-` and `_`, starting with a letter, such as `billing`), a **Name** and the **URL**, and the **Credentials** if the receiver needs them.
5. Pick a **Payload** transform if the receiver needs one. **Preview payload** shows a workflow notification rendered with it.
6. Select **Add target**.
7. Copy the signing secret. The dialog also says whether a published workflow already names the key; if none does, add a **Send to…** or **Notify people** step with that target in the workflow editor and publish it.

If a published workflow uses a key with no target, a warning lists it. Select **Set up target…** beside it. Until a target exists, those sends are only recorded in the job's history.

On a target: **Edit target…**, **Pause target**, **Resume target**, **Send test event** and **Delete target…**.

## Send email

Fieldline sends plain-text email through an SMTP server you set up once. Email uses the same subscriptions, targets, retries and delivery history as webhooks.

1. Open **Email**.
2. Enter the **SMTP server**, **Port** (1 to 65535) and **Encryption** (STARTTLS on 587 or TLS on 465 for most providers), the **User name** and **Password** if the server needs them, and the **Send from** address.
3. Select **Save settings**. The password is stored encrypted, like file storage credentials, and is never shown again.
4. Enter your address under **Send a test email to** and select **Send test email**.

To email people when something happens, give a webhook subscription or an action target a `mailto:` address instead of a URL. Separate several addresses with commas: `mailto:dispatch@example.com,noc@example.com`. Or pick **Email** in **Start from a template**.

- A workflow's **Notify people** step that names an email target sends its message by email. A subscription emails every matching event.
- The subject and body come from the template's `subject` and `text` (see [Write payload templates](#write-payload-templates)). Without a template the subject is `[Fieldline]` and the event's one-line summary, and the body adds the address and the job link.
- Each email carries the event ID in `Message-ID` and `X-Fieldline-Event`.
- A sent email shows as delivered with status 250. If the server refuses it or email is not set up, the delivery is retried like a webhook and can be retried by hand once it is dead.
- **Send test event** on an email subscription or target sends the test event as an email.

**Remove settings…** stops all email. Deliveries then wait and retry until a server is set up again.

## Write payload templates

The **Template: your own payload** transform (`template.v1`) builds the body from JSON in its config, not from code. Every preset is such a template, so you can change any part of it.

```json
{
  "body": { "text": "*{{ summary }}*{{ link | prefix: \"\\n\" }}" },
  "headers": { "X-Team": "dispatch" },
  "baseUrl": "https://fieldline.example.com"
}
```

- `body` is any JSON. Texts in it may hold `{{ expressions }}`. A text that is only one expression keeps the value's type: `"{{ job }}"` sends the whole job object.
- `format` says how the body is sent: `json` (the default), `form` (`application/x-www-form-urlencoded`: the body is an object of fields; numbers become text, a list repeats the field, `null` leaves it out, an object is sent as JSON text) or `text` (the body is one text, sent as `text/plain`).
- `headers` adds HTTP headers for things that are not secret. The signature headers (`webhook-id`, `webhook-timestamp`, `webhook-signature`) cannot be changed, and `Authorization` belongs in [credentials](#store-credentials-for-an-api). A `Content-Type` header replaces the format's own.
- `baseUrl` is the address used for job links. Without it, `FIELDLINE_PUBLIC_URL` is used; with neither, `link` is empty.
- `subject` and `text` are used when the URL is an email address (see [Send email](#send-email)).

What a template can read:

| Name | What it is |
|---|---|
| `summary` | One line about the event, such as `JOB-2026-000123 Drop install: Moved to Scheduled`. A workflow step's own message wins. |
| `link` | The job's page, when a base URL is known. |
| `address` | The job's address on one line. |
| `job` | The job as `GET /jobs/{id}` shows it now: `job.number`, `job.title`, `job.stage.name`, `job.priority`, `job.customData.…`, and so on. Null for events without a job. |
| `event` | `event.id`, `event.type`, `event.subject`, `event.time`, `event.sequence`. |
| `data` | The event's own data. |
| `actor` | Who made the change: `actor.name`, `actor.role`. |
| `config` | The template config itself, for your own settings. |
| `secret` | The destination's secret credential, for an API that wants it in the body or a header of its own. Shown as `••••` in previews and test results. |

Filters follow a `|`: `default: "text"` (when empty), `upper`, `lower`, `json`, `truncate: 140`, `prefix: "text"` and `suffix: "text"` (added only when the value is not empty), and `date` (`2 Jan 2026 14:05 UTC`). For example `{{ link | prefix: "\n<" | suffix: "|Open job>" }}` writes a Slack link only when there is one.

A template with a mistake (an unknown filter, a missing `}}`) is refused when saving. **Send test event** renders the `webhook.test` event through the template, so the chat room shows a real message.

## Related pages

- [Configuration](configuration.md)
- [Security](security.md)
- [Installation](installation.md)
- [Admin tasks](admin-tasks.md)
- [Integrations](integrations.md)
- [API](api.md)
- [Troubleshooting](troubleshooting.md)
