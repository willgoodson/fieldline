# Troubleshooting

Troubleshooting lists the problems people hit most, what the message means, and what to do. Error texts are quoted as the server or the page shows them, so you can search for them.

Start with the server's logs (JSON lines on standard output; set `LOG_LEVEL=debug` for more), then `GET /health` and `GET /ready`.

## The server will not start

| You see | Cause and fix |
|---|---|
| `Missing required environment variable DATABASE_URL` | Set `DATABASE_URL` in the environment. `bin/fieldline` does not read `.env`; `npm run serve` does. See [Installation](installation.md#7-run-the-server). |
| `Missing required environment variable FIELDLINE_TOKEN_SECRET` | Set it. It must be at least 32 characters. |
| `FIELDLINE_TOKEN_SECRET must be at least 32 characters` | Use a longer value. Keep it: changing it later breaks saved credentials (see below). |
| `FIELDLINE_PORT must be within 57000-57500` | Choose a port in the range. The server refuses other ports. |
| `FIELDLINE_OUTBOUND_PRIVATE must be allow or block` | Fix the value. The default is `allow`. |
| `FIELDLINE_STORAGE=s3 needs S3_ENDPOINT and S3_BUCKET` (or `ftp needs FTP_HOST`) | Set the missing settings, or change `FIELDLINE_STORAGE`. See [Configuration](configuration.md#file-storage). |
| `environment variable JMS_… is deprecated; rename it to FIELDLINE_…` | Not an error. Rename the variable in `.env` when convenient. See [Upgrading](../upgrading.md#environment-variables). |
| The port is already in use | Another process holds the port. Find it with your system's tools, or change `FIELDLINE_PORT`. |

## Migrations

Migrations run on start (`npm run serve`) and with `npm run db:migrate`. Each one runs in its own transaction, so a failed migration is rolled back and not recorded. The server logs the file name it is applying.

- **`permission denied to create extension`** (`postgis` or `pg_trgm`). The migrating role must be allowed to create these extensions. Grant it, or create the extensions with a more privileged role first, then run `npm run db:migrate` again.
- **A migration fails midway.** Read the database error in the log. The database is as it was before that file. Fix the cause and run `npm run db:migrate` again. Do not edit an applied migration.
- **Two processes start at once.** A migration lock makes the second wait. It is not an error.
- **Before any migration on an install with data**, back up first. See [Admin tasks](admin-tasks.md#back-up).

## Sign-in

| You see | Cause and fix |
|---|---|
| `Too many sign-in attempts. Try again in N minutes.` (`429`) | The per-address limit is reached. Wait for the minutes shown. Behind a proxy, every user shares the proxy's address unless `FIELDLINE_TRUSTED_PROXIES` lists it. The counters are in memory, so a server restart also clears them. See [Security: rate limits](security.md#rate-limits-on-sign-in). |
| `That login name or password is wrong, or this sign-in is switched off.` | Check the login name and password. Setting a password signs the person out everywhere. An admin can reset it under **Set password…**. |
| A sign-in code is refused, or it is locked | A code works once and expires after 24 hours. Five wrong tries lock it. Issue a new one under **More > Issue sign-in code…**. |
| `This sign-in has ended. Sign in again.` | The refresh token was replaced, the session was ended, or the person was deactivated. Sign in again. |
| `Not available for your role` on a page | The role lacks the permission for that page. The top bar shows only pages you can use. See [Admin tasks: roles](admin-tasks.md#roles). |
| Signed out on every device | Someone reset the person's password or secret, deactivated the person, or ended the sessions. Or the token secret changed (see below). |

## Saved credentials and the token secret

| You see | Cause and fix |
|---|---|
| `stored credentials cannot be decrypted (the server's token secret changed); enter them again` | `FIELDLINE_TOKEN_SECRET` changed, so sealed values cannot be opened. Put the original secret back if you still have it. If not, enter the credentials again on their page (file storage, email, or a webhook or target's **Edit…**). See [The token secret](operations.md#the-token-secret). |
| `integration inbound secret cannot be decrypted` in the log | The inbound signing secret was sealed with another token secret. Use **Rotate secret…** on the integration and give the sender the new secret. Pushed messages are refused until then. |
| Calendar links stop working after a secret change | Existing links keep working, because only a hash of each token is checked. If a link cannot be shown again, rotate the feed for a new one. |
| Deliveries fail with a readable cause after the secret changed | Recreate the webhook, or open **Edit…** and enter its credentials again. |

## Outgoing connections

Fieldline refuses some destinations on purpose. The delivery log, the integration's last check or the storage test says why, in words.

| You see | What it means and what to do |
|---|---|
| `Blocked: <host> resolves to 169.254.169.254, a link-local address (cloud metadata)…` | Link-local and cloud metadata addresses are never allowed, and this cannot be overridden. Point the URL at the real receiver. See [Outbound network safety](operations.md#outbound-network-safety). |
| `Blocked: …` for a private address, with `FIELDLINE_OUTBOUND_PRIVATE=block` | Loopback and private networks are refused in this mode. Add the host or network to `FIELDLINE_OUTBOUND_ALLOW` and restart, or set `allow`. |
| `422 blocked_url` or `blocked_host` when saving | The URL or mail server is a refused IP address. Use a host name or another address. |
| `HTTP 500 Internal Server Error: …` | The receiver answered with an error. The start of its answer follows. Fix the receiver, then retry. |
| `Connection refused by host:port` | Nothing listens there: a wrong port, or the receiver is down. |
| `DNS lookup failed: the host name … does not exist` | The host name is misspelt, or it is not public. Check it. |
| `Timed out: no answer from host within 10 s` | Too slow, or a firewall drops the traffic. Check the route from the server. |
| `TLS error: …` | The certificate is not trusted (self-signed, expired or wrong name), or an `https` URL points at a plain `http` server. |
| Deliveries listed as **dead** | They used up their retries. Fix the cause, then **Retry dead deliveries** on the subscription. |
| Email is refused or not sent | Check the **Email** settings and use **Send test email**. A refused message is retried like a webhook. |
| `409 integration_polls` when a system posts a message | The integration checks a URL instead. Switch it to **They send to Fieldline** under **Edit…**, or have the sender stop posting. |

## Inbound integrations

- **A message failed.** Open **View** on it in the **Messages** tab. The reason names the field or the step. Fix the cause (mapping, job or workflow), then **Replay** it. A replay runs the same mapping on the same data, so it fails again until something changes.
- **`invalid_message`.** The message lacks a required field, or has the wrong shape. The sender must change what it sends, or the expected fields in the mapping must match.
- **`mapping_failed`.** An expression could not be worked out for this message. Try the message on **Test a message**.
- **`guard_failed`.** The job refused the change because a workflow rule is not met. Set **If the job refuses the change** to **Carry on** only if that is right for the flow.
- **A signed message is refused with `401`.** Check that the signature uses the decoded key, the same id and timestamp you send, the exact body bytes, and a clock within 5 minutes of the server's. See [Sign inbound messages](integrations.md#sign-inbound-messages).
- **A URL check keeps failing.** The status shows the cause, for example `HTTP 503 Service Unavailable` or `Items path data.order is not in the answer`. After repeated failures the check waits longer, up to 6 hours. **Check now** runs it again.

## Photos and files

Upload problems come back with these codes. The page shows the message beside the file.

| Code | Meaning |
|---|---|
| `too_large` | The file is bigger than its type allows, such as 30 MB for a JPEG or 10 MB for a CSV. The message names the limit. |
| `unsupported_content_type` | The file type is not accepted, or a photo is not an image. See the accepted list on **File storage** in Operations. |
| `content_mismatch` | The bytes are not the type the file claims to be, for example a renamed file. Export it again as the real type. |
| `size_mismatch` | The upload was not the size declared. Upload again. |
| `upload_interrupted` | The connection dropped during the upload. On a phone the photo waits and uploads when there is signal (**Retry upload**). |
| `job_closed` (`409`) | The job is done or cancelled, so it takes no new files. |
| `upload_missing` (`409`) | The bytes never arrived at the upload address. Upload again. |

Other causes:

- **An upload fails behind a reverse proxy** with `413` or a dropped connection. The proxy's body-size limit is below the file size. Raise `client_max_body_size` (or its equivalent) to at least 64 MB. See [Installation](installation.md#8-run-behind-a-reverse-proxy).
- **S3 uploads fail in the browser.** The bucket has no CORS rule allowing PUT from the app's address, or the browser cannot reach the bucket. Set **Public endpoint** if browsers use a different address. See [Operations: S3-compatible](operations.md#s3-compatible).
- **FTP with a self-signed certificate.** Tick **Accept a self-signed certificate** only if you need it, or install a trusted certificate.

## Jobs, dispatch and the field app

- **Moving a job is refused.** The step shows **Not yet:** with the reasons: a form, photos, open tasks, a hold or a missing field. Fix those, then try again. **Not available to you** means your role cannot take the step, or the job is with another department.
- **A save conflicts because someone else changed the job.** Reload the job, check the change, and apply yours again. API clients must send `If-Match` with the job's ETag (see [API](api.md#send-requests-safely)).
- **`428` on `PATCH`.** The request has no `If-Match` header. Get the job first and send its ETag.
- **`422 idempotency_key_reused`.** The `Idempotency-Key` was used for a different request. Use a new key for the new request.
- **Create job says there are no job types.** Add one under **Workflows**. See [Workflows and forms](workflows-and-forms.md#add-a-job-type).
- **A CSV import row says `Unknown job type` or `there is no job …`.** The job type key must match exactly, and a job number never creates a job. See [Work orders: import](work-orders.md#import-jobs-from-a-spreadsheet).
- **Address suggestions do not appear.** The server needs internet access to the three address services. The dialog shows no error when they are unreachable. See [Operations: address lookup](operations.md#address-lookup).
- **Map tiles do not load.** The browser needs internet access to OpenStreetMap tiles.
- **The field app says `n changes were not accepted`.** The server refused queued changes, and the reason is in the red box. Open the job, fix the cause, then **Dismiss all…** or ✕. For a photo, **Retry upload**, or discard it.
- **Field work is queued and not sending.** The bar shows `No signal · n changes saved on this phone`. Reach signal and tap it to send now. If the sign-in lapsed while offline, sign in once with signal first.
- **Today is empty for a technician.** The person is on no crew. Ask an admin to add them to one. See [People and crews](people-and-crews.md#put-people-on-a-crew).
- **A calendar subscription fails in the phone's calendar app.** The link starts with the address you use. Set `FIELDLINE_PUBLIC_URL` to the public address the phone can reach.

## Health and the logs

- **`GET /ready` returns `503`.** The server cannot reach the database. Check `DATABASE_URL`, the database and the network. `GET /health` returns `200` while the process runs, so use it to tell a dead process from a dead database.
- **The event log or the integration message log is large.** Nothing deletes from them. See [Data growth](operations.md#data-growth) for the size check.

## Related pages

- [Operations](operations.md): the Operations page, deliveries, file storage and the token secret in detail.
- [Security](security.md): rate limits, encrypted secrets and the outbound rules behind these messages.
- [Installation](installation.md): the reverse proxy, migrations and the first start.
- [Configuration](configuration.md): every setting named here.
- [Integrations](integrations.md): inbound messages, the mapping and replay.
- [Decisions and known gaps](decisions-and-known-gaps.md): the limits behind some of these answers.
