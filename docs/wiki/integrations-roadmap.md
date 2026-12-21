# Integrations roadmap (proposals)

Proposals for further integrations that are not built yet, and the rules each one must follow.

Proposals for further outbound and identity integrations. Nothing on this page is built yet. Each one follows the rules the built integrations follow:

- **Configuration over code.** A vendor is a preset (data), not a code path. Presets fill in a generic mechanism that works with any provider of that kind.
- **Reuse what exists.** Webhook subscriptions and action targets, the `template.v1` payload templates, secrets sealed like the SMTP password, the delivery log with retries, and the `Send test` preview.
- **Every feature ships with its API, UI, tests and docs.**

What is built today: presets for chat (Slack, Teams, Google Chat, Discord, Mattermost), alerting (PagerDuty, Opsgenie), SMS and push (Twilio, ntfy), automation platforms and generic JSON or REST APIs; encrypted credentials for outbound HTTP (bearer, Basic, API key header, or a secret in the body); form-encoded and plain-text bodies; email through an SMTP server, calendar feeds (iCalendar links), and CSV import and export of jobs. Inbound integrations are covered separately.

## 1. Text messages (SMS) through any HTTP provider

**Need.** Crews and site contacts often read texts, not email or chat: "crew on the way", "job done", "SLA at risk".

**Shape.** Most SMS gateways (Twilio, Vonage, MessageBird, Plivo, regional ones) take one authenticated HTTP request per message. So SMS is a webhook target with a preset, not a new channel:

- Presets in `presets.json` with the URL pattern, the body shape (form-encoded or JSON) and the auth header for each provider. A generic "SMS over HTTP" preset covers the rest.
- Two additions to the template transform: form-encoded bodies (`config.encoding: "form"`), and a `{{ text | truncate: 160 }}`-style default message.
- Recipients: a `{{ job.siteContact.phone }}` expression or a fixed number list, normalized to E.164 (a small, rule-based normalizer; no phone library).
- The provider's API key is stored as a sealed target secret and sent as a header, never shown again.

**Open questions.** Consent and opt-out for site contacts (STOP handling is inbound); per-message cost, so a rate limit per target; whether people get a phone field for crew texts.

**Status.** Partly built: the Twilio SMS preset, form-encoded bodies (`format: "form"`) and sealed credentials. Still open: phone-number normalization, a site-contact phone field and more SMS providers.

**Effort.** Small: about one preset file, one transform option, and a phone field.

## 2. Accounting and ERP push (time, materials, closed jobs)

**Need.** Billing and job costing happen in an accounting or ERP system. Today an admin exports CSV or builds a webhook by hand.

**Shape.**

- Events already carry what is needed (`job.closed`, usage recorded and approved). A **mapping preset** per target type turns them into the system's document: a timesheet line, a material issue, an invoice draft. The mapping is a `template.v1` body with a lookup from T&M codes to the system's item codes. T&M codes already have an `externalRef`.
- **Batching**: an option on a subscription to send once a day (or when N events are waiting) as one request with an array. Many ERPs dislike one call per line.
- **Write-back**: the receiving system's document ID is stored as an external ref on the job (for example `erp:INV-1042`), taken from the response by a JSONPath in the target config. That makes retries safe: a job that already has the ref is skipped.
- Presets to start with: a generic "JSON lines to any REST endpoint", then one for a widely used cloud accounting API (as data).

**Open questions.** OAuth2 client-credentials token refresh for target auth (needed by most ERPs, and useful for every target); who approves usage before it is pushed (the existing review step).

**Effort.** Medium: batching and write-back are new in the delivery worker.

## 3. Sign-in with the company identity provider (OIDC)

**Need.** Larger customers want single sign-on and offboarding in one place, not separate Fieldline passwords.

**Shape.**

- Standard OpenID Connect (authorization code with PKCE). Works with Entra ID, Okta, Google Workspace, Keycloak, Auth0 and others from one generic implementation. Settings in Ops: issuer URL, client ID, client secret (sealed), and the scopes. Discovery comes from `/.well-known/openid-configuration`.
- **Linking**: a person signs in when the token's `email` (or a configured claim) matches a person's sign-in name. Optional just-in-time creation with a default role.
- **Role mapping**: a table from a groups claim value to a Fieldline role and departments, as configuration.
- Existing sessions and refresh tokens are kept; OIDC only replaces the password step. Deactivating the person in Fieldline still cuts access at once. An option to turn off password sign-in for linked people.
- A small dependency is acceptable here (a maintained OIDC and JOSE library); hand-written JWT checking is not worth the risk.

**Open questions.** SCIM provisioning (later); one IdP or several; whether the field app's offline sessions need a longer refresh window.

**Effort.** Medium.

## 4. Map layers: WMS, XYZ tiles and GeoJSON overlays

**Need.** Utilities and municipalities keep their assets in a GIS: poles, ducts, cabinets, parcels, outage areas. Dispatchers and crews want them on the Fieldline maps.

**Shape.**

- A **map layers** list in Ops: name, kind (`xyz`, `wms`, `geojson`), URL, attribution, minimum zoom, on by default or not, and which maps show it (board, job page, field app).
- XYZ and WMS go straight to Leaflet's tile and WMS layers; nothing new to install. GeoJSON is fetched through a small server proxy with a size limit and a cache time. The proxy keeps credentials (a sealed header) off the browser and avoids CORS problems.
- A layer switcher on each map. Styling of GeoJSON (colour, popup fields) is configuration, not code.
- Later: show a job's location against a layer feature, and set a job's location by picking a feature.

**Open questions.** Offline in the field app: tiles are large, so only GeoJSON layers below a size limit; coordinate systems other than WGS84 (WMS can reproject; GeoJSON must be WGS84).

**Effort.** Small to medium.

## 5. Other candidates

- **Web Push to the field app.** A new booking or a change to today's work as a phone notification. Standard Web Push (VAPID) needs no vendor. Fits the field app's service worker. Medium effort.
- **Scheduled email reports.** SLA and backlog summaries emailed on a schedule, using the email channel and the existing reports. Small.
- **Signed document export.** A job pack (work order, forms, photos) as one PDF or ZIP pushed to document storage (any S3-compatible bucket or WebDAV) when a job closes. Medium.
- **Calendar: free/busy for dispatch.** Read people's busy times from their calendar (CalDAV or a published free/busy URL) to warn about clashes on the board. This reads another system, so it belongs with the inbound work.
- **Target auth: OAuth2 client credentials and mutual TLS.** Shared by items 1 and 2 and useful for every webhook target. Medium.

## Suggested order

1. Target auth: OAuth2 client credentials (static keys, Basic and bearer tokens are built).
2. More SMS presets and phone-number normalization.
3. Map layers.
4. OIDC sign-in.
5. Accounting and ERP push (batching and write-back).

## Related pages

- [Integrations](integrations.md)
- [Operations](operations.md)
- [Decisions and known gaps](decisions-and-known-gaps.md)
