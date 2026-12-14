# API

Everything the pages do goes through the REST API. Another system can use it the same way.

## Create a service client

A service client is an account for another system.

```bash
npm run client:create -- --name "Billing" --role service --scopes jobs:read,events:read
```

Options: `--name` (required), `--role`, `--scopes`, `--org`, `--departments`. The default role is `admin`.

The command prints the client ID and secret. The secret is shown once. Run it where the server's `.env` is available.

You can also add a person with the **Service (integration)** role on `/people/`. See [People and crews](people-and-crews.md).

## Get a token

Send a POST to `/oauth/token` with JSON:

```json
{ "grant_type": "client_credentials", "client_id": "...", "client_secret": "..." }
```

HTTP Basic with the ID and secret also works. The answer holds an `access_token`. Send it as `Authorization: Bearer <token>`. Tokens last 1 hour by default (`FIELDLINE_TOKEN_TTL_SECONDS`). Request a new one when it expires.

Sign-in attempts are rate limited per IP address.

## Use the API browser

Open `/docs/`. It lists every endpoint from `/openapi.json`. Use the filter box to find one. Each endpoint shows its parameters, bodies and answers. It is a reference. It doesn't send requests for you.

## Know the rules

- Send an `Idempotency-Key` header on POST requests so a retry doesn't repeat the change.
- Send `If-Match` with a job's version when changing it. A stale version is refused.
- Find a job by an outside ID with `GET /jobs?externalRef=bss:SO-88231`. Create or update one with `PUT /jobs/by-external-ref/{system}/{externalId}`.
- Lists use cursor paging.
- Errors are problem documents with a `code`.

## Receive webhooks

Create a subscription under **Outbound webhooks**. See [Operations](operations.md). Each delivery has three headers:

- `webhook-id`
- `webhook-timestamp`
- `webhook-signature`

Verify the signature with the subscription secret (Standard Webhooks). The body is a CloudEvent. Delivery is at least once, so de-duplicate on `webhook-id`.

## Read the change feed

Use the feed to catch up after a missed webhook or to rebuild state. It needs `events:read`.

1. `GET /events/head` returns the latest `sequence`.
2. `GET /events?after=<cursor>&limit=1000` returns events and a `nextCursor`.
3. Use `types=job.*,task.*` to filter. Use `jobId` for one job.
4. Save `nextCursor` and use it as `after` next time.
