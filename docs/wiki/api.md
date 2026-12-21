# API

Every page in Fieldline uses the REST API. Other systems use the same API, with the same permissions and audit trail.

- Base URL: the server address, for example `http://127.0.0.1:57000`.
- Full reference: the API browser at `/docs/`, built from `/openapi.json`. The browser lists every endpoint with its parameters, bodies and answers. It doesn't send requests for you.
- Errors are problem documents (`application/problem+json`) with a `code` field.

## Create a service client

A service client is an account for another system. Run this where the server's `.env` is available:

```bash
npm run client:create -- --name "Billing" --role service --scopes jobs:read,events:read
```

| Option | Meaning |
|---|---|
| `--name` | Required. The client's name. |
| `--role` | One of the roles in [People and crews](people-and-crews.md). Default: `admin`. |
| `--scopes` | Comma-separated permissions. Default: all of them for `admin`, `jobs:read` otherwise. |
| `--org` | Contractor company ID. |
| `--departments` | Comma-separated departments the client may act on. |

The command prints the client ID and secret. **The secret is shown once.** Store it at once.

You can also add a person with the **Service (integration)** role on `/people/`.

## Get a token

Send a POST to `/oauth/token` with JSON:

```json
{ "grant_type": "client_credentials", "client_id": "...", "client_secret": "..." }
```

HTTP Basic authentication with the ID and secret also works.

The answer has an `access_token`. Send it on every request:

```http
Authorization: Bearer <token>
```

Tokens last 1 hour by default (`FIELDLINE_TOKEN_TTL_SECONDS`). Request a new one when it expires.

Sign-in attempts are rate limited per IP address.

## Send requests safely

- **Retries.** Send an `Idempotency-Key` header on every POST. A repeated key returns the first answer and doesn't repeat the change. Keys are kept for 24 hours. Reusing a key for a different request is refused with `422 idempotency_key_reused`.
- **Concurrent edits.** A `PATCH` needs an `If-Match` header with the ETag from a `GET` of the same job. The ETag is the job's `version`. Without it, the server answers `428`. If someone else changed the job since, the server refuses the change.
- **Lists.** Lists use cursor paging. Pass the `cursor` from one page to get the next.

## Find and update jobs by an outside ID

Use the ID from another system, such as a BSS order number. Use the form `system:externalId`.

- Find a job: `GET /jobs?externalRef=bss:SO-88231`
- Create or update a job: `PUT /jobs/by-external-ref/{system}/{externalId}`
- Create or update many jobs: `POST /jobs/import` with up to 200 `rows` (each with `system` and `externalId`). Add `"dryRun": true` to see what would happen first. Each row gets its own result: `created`, `updated`, `unchanged` or `failed` with the reason.

## Send work in (inbound integrations)

Another system posts signed JSON to `POST /integrations/{key}/inbound`. The secret is `whsec_<base64>`; the signature
is HMAC-SHA256 over `<webhook-id>.<webhook-timestamp>.<body>` with the base64-decoded key, sent as
`webhook-signature: v1,<base64>`. See [Sign inbound messages](integrations.md#sign-inbound-messages) for the headers
and a Node.js example.

## Receive webhooks

Create a subscription under **Outbound webhooks** on the Operations page. See [Operations](operations.md#send-events-to-another-system).

Each delivery has three headers:

| Header | Use |
|---|---|
| `webhook-id` | Unique ID of the message. Use it to skip duplicates. |
| `webhook-timestamp` | When the message was sent. |
| `webhook-signature` | Signature to check with the subscription secret (Standard Webhooks). |

The body is a CloudEvent. Delivery is at least once, so de-duplicate on `webhook-id`. Deliveries can arrive out of order.

The signature works the same way as for inbound messages: HMAC-SHA256 over `<webhook-id>.<webhook-timestamp>.<body>`
with the base64-decoded part of the `whsec_` secret, sent as `v1,<base64>`. To check it, compute the same value and
compare; also reject timestamps more than 5 minutes old. See [Sign inbound messages](integrations.md#sign-inbound-messages)
for an example.

## Read the change feed

The change feed lists every event in the order it was saved. Use it to catch up after a missed webhook or to rebuild state. It needs the `events:read` scope.

1. `GET /events/head` returns the latest `sequence`.
2. `GET /events?after=<cursor>&limit=1000` returns `events` and a `nextCursor`. Start with `after=0`. `limit` defaults to 100 and can be at most 1000.
3. Filter with `types=job.*,task.*`, or with `jobId` for one job.
4. Save `nextCursor` and send it as `after` next time.

## Related pages

- [Integrations](integrations.md)
- [Security](security.md)
- [Operations](operations.md)
- [Architecture](architecture.md)
- [Development](development.md)
- [Glossary](glossary.md)
