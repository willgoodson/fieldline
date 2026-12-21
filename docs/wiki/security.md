# Security

Security summarizes how Fieldline protects people, credentials, outgoing connections and the audit trail, and what you must do to keep them that way.

Each area below states the behaviour in brief and links to the detail in [Operations](operations.md) and [Admin tasks](admin-tasks.md). The design rules are in [Design](../DESIGN.md#access).

## Sign-in and sessions

- **People** sign in with a login name and password, a one-time sign-in code, or (for service clients) a client ID and secret. Passwords are stored as scrypt hashes (N=16384, r=8, p=1). A password must be 10 to 200 characters.
- **Sign-in codes** are 8 characters from a set with no look-alike letters or digits. Each works once, on one device, for 24 hours. Five wrong tries lock the code. The server keeps only a keyed hash of it.
- **Access tokens** are HS256 JWTs signed with `FIELDLINE_TOKEN_SECRET`. They last one hour by default (`FIELDLINE_TOKEN_TTL_SECONDS`). Each carries its session ID, so signing out, deactivation and a secret reset cut off access at once.
- **Refresh tokens** belong to a session, one per device, and rotate on every use. Reusing a replaced token ends the whole session family. A retry within 30 seconds of the rotation is allowed, so a flaky connection does not sign people out.
- **Service clients** use the OAuth2 client credentials grant. They never get refresh tokens or sign-in codes. Reset a client's secret with **Reset secret…** on its row; the old secret stops at once.

See [People and crews](people-and-crews.md) for how an admin sets passwords, issues codes, and ends sessions.

## Roles and permissions

Seven roles exist: admin, dispatcher, department lead, technician, contractor, read only, and service (an integration client). Each role sets default permissions, called scopes. Admins can change them on a person. Roles and scopes are checked again on every request, so a change applies without a new sign-in.

| Scope | Lets the holder |
|---|---|
| `jobs:read`, `jobs:write`, `jobs:transition` | Read jobs, change them, and move them through workflow steps. |
| `events:read` | Read the change feed (`GET /events`). |
| `reports:read` | Open SLA reports. |
| `integrations:manage` | Set up inbound integrations. |
| `webhooks:manage` | Set up outbound webhooks. |
| `admin:config` | Change workflows, forms, T&M codes, action targets, file storage and email. Open the People page. |
| `admin:clients` | Add and change people and service clients. |

Full defaults per role are in [Admin tasks](admin-tasks.md#roles).

Beyond scopes, the server applies these rules:

- **Department leads** act only on jobs whose current stage belongs to their departments. The server enforces this, not only the page.
- **Contractors** see only jobs assigned to their company.
- **Field technicians and contractors** edit only a job's notes and details. They can clear only the holds they added.
- **Office-only notes** are hidden from field roles, and the events for them carry no body.
- **Calendar links** are read-only, and each is a bearer link. Anyone with it can read those bookings without signing in. Rotate it if shared by mistake.

## Encrypted secrets

Credentials that Fieldline must use later, such as a storage password or a webhook's API key, are stored encrypted, never hashed. They are shown only as masked values (`Set · ends in 1234`), and never appear in previews, test results, delivery errors or logs.

How the keys are made:

- Every key is derived from `FIELDLINE_TOKEN_SECRET` with HMAC-SHA256, using a purpose label. One purpose cannot read another's data.
- Sealed values use AES-256-GCM, stored with an `enc:v1:` prefix.
- Scrypt is used for passwords and client secrets. Sign-in codes and calendar link tokens are stored as hashes.

What is sealed: storage credentials, the SMTP password, webhook and action target credentials, integration polling credentials, and webhook and inbound integration signing secrets. Calendar feed links keep a hash for lookup and a sealed copy, so the link can be shown again.

**The token secret is effectively fixed.** Changing it makes every sealed value unreadable. A value that cannot be decrypted fails with `stored credentials cannot be decrypted (the server's token secret changed); enter them again`. Issued access tokens stop working, and sign-in codes must be reissued. Before any change, follow [The token secret](operations.md#the-token-secret). Use at least 32 random characters outside a laptop, and never reuse the development value.

## Outbound network guard

Admins choose where Fieldline connects: webhook and action target URLs, the URLs that inbound integrations check, the mail server, and S3 or FTP storage. Each connection is checked when it is made, against the address it actually reaches, and again on every redirect. A host name that resolves to a refused address is refused.

Always refused, whatever the settings: link-local addresses (`169.254.0.0/16`, `fe80::/10`), cloud metadata addresses (`fd00:ec2::254`, `100.100.100.200`), "this network", multicast, broadcast and reserved ranges, including their IPv4-mapped and NAT64 forms.

Loopback and private networks are allowed by default. Set `FIELDLINE_OUTBOUND_PRIVATE=block` to refuse them, and list exceptions in `FIELDLINE_OUTBOUND_ALLOW`. Webhook and action deliveries never follow redirects. Integration URL checks follow at most three.

One limit to know: when an `HTTPS_PROXY` is set, the proxy resolves host names itself, so the proxy has to apply its own rules as well. The guard covers outbound connections only. Details: [Outbound network safety](operations.md#outbound-network-safety).

## Signed webhooks and inbound messages

Outbound deliveries and inbound messages both follow [Standard Webhooks](https://www.standardwebhooks.com/):

- Each secret looks like `whsec_` followed by base64. The key is the decoded part after `whsec_`. A subscription's secret is shown once, when you create it.
- The signature is `v1,` followed by base64 HMAC-SHA256 over `<webhook-id>.<webhook-timestamp>.<body>`.
- Receivers check the signature, reject timestamps more than 5 minutes off, and skip a `webhook-id` they have already handled. Delivery is at least once and may arrive out of order.
- Inbound messages with a missing or wrong signature are refused with `401` and are not logged. A message id that was already processed or ignored is not run again.

The signing secrets are encrypted at rest. See [API: receive webhooks](api.md#receive-webhooks) and [Inbound integrations: sign messages](integrations.md#sign-inbound-messages) for examples.

## Rate limits on sign-in

Sign-in attempts are counted per IP address in a fixed 15-minute window, in memory, per server process:

| Attempt | Limit per 15 minutes |
|---|---|
| Password sign-in | 30 |
| Sign-in code | 30 |
| Token refresh | 300 |
| Failed client ID and secret (`client_credentials`) | 30 |

Going over the limit answers `429 too_many_requests` with the minutes to wait.

Three things to know:

- The count uses the address the connection came from. Behind a reverse proxy, list the proxy in `FIELDLINE_TRUSTED_PROXIES` and the server reads the client's address from `X-Forwarded-For` instead. Only proxies on that list are believed, so clients cannot pick their own address. Without it every user shares the proxy's limit. See [Installation: reverse proxy](installation.md#8-run-behind-a-reverse-proxy).
- The limit is in memory, so each server process counts on its own. Several processes allow several times the number.
- For `client_credentials` only failures count, so busy integrations are never slowed. Once an address reaches 30 failures, every `client_credentials` attempt from it, right or wrong, waits until the window ends.

## Append-only event log

Every change writes an event in the same database transaction as the change, so an event exists if and only if the change committed. Events carry the actor, the time and the source. The change feed, the job history and the warehouse export all read them.

The trigger `events_no_update` (migration `001_foundation.sql`) refuses every `UPDATE` and `DELETE` on `events`. Nothing in the application deletes events. Archiving is a database administrator's task, described in [Data growth](operations.md#data-growth). Do not drop the trigger.

## Files

- Uploads are checked by their bytes, not only their name. Each accepted type has a size limit, from 10 MB (text and CSV) to 60 MB (TIFF). A file whose content does not match its declared type is refused.
- Downloads use short-lived signed links, given only to people who can see the job.
- Download names are cleaned before they go into the `Content-Disposition` header.

## Hardening checklist

1. Set a long random `FIELDLINE_TOKEN_SECRET` and a real database password. Never use the `.env.example` values outside a laptop.
2. Keep the server on loopback behind an HTTPS reverse proxy. Set `FIELDLINE_PUBLIC_URL` to the `https://` address.
3. Consider `FIELDLINE_OUTBOUND_PRIVATE=block`, with `FIELDLINE_OUTBOUND_ALLOW` for the internal systems you need.
4. Keep `FIELDLINE_TEST_HOOKS` unset. It enables test-only endpoints.
5. Give people the least role that does their job. Use the service role, not admin, for integrations.
6. Back up the database, the files and `.env` together, and keep the token secret with the backup (see [Admin tasks](admin-tasks.md#back-up)).
7. Watch the CI security job (govulncheck and npm audit) and merge Dependabot updates. See [Development](development.md#ci).

## Related pages

- [Configuration](configuration.md): the settings behind these rules.
- [Operations](operations.md): the Operations page, outbound destinations, file storage and the token secret.
- [API](api.md): service clients, tokens and the change feed.
- [Admin tasks](admin-tasks.md): roles, permissions and backups.
- [Troubleshooting](troubleshooting.md): what the sign-in and decryption errors mean.
- [Decisions and known gaps](decisions-and-known-gaps.md): SSO and in-memory limits.
