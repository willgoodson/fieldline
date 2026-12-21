# Configuration

Configuration lists every environment variable Fieldline reads, its default, and what it does.

The server reads settings from its process environment only. The npm scripts load `.env` for you (`node --env-file-if-exists=.env`), but `bin/fieldline` does not, so a production service must export the variables itself. Changes take effect at the next start. Settings are read once, when the process starts, and a few of them only matter on the first start (noted below). [Installation](installation.md) covers where to set them.

## Required

| Variable | Default | What it does |
|---|---|---|
| `DATABASE_URL` | none (required) | PostgreSQL connection string, for example `postgres://user:password@host:5432/fieldline`. Used by `serve`, `migrate`, `seed` and `client create`. |
| `FIELDLINE_TOKEN_SECRET` | none (required) | Signing key for access tokens, and the root that every other sealed key is derived from. At least 32 characters or the server refuses to start. See [The token secret](security.md#encrypted-secrets). |

## Server

| Variable | Default | What it does |
|---|---|---|
| `FIELDLINE_HOST` | `127.0.0.1` | Address the server listens on. Use `0.0.0.0` only if something outside the machine must reach it directly. Behind a proxy, keep it on loopback. |
| `FIELDLINE_PORT` | `57000` | Port the server listens on. Must be between 57000 and 57500 (the local port policy); other values are refused. |
| `FIELDLINE_PUBLIC_URL` | empty | The public address, such as `https://fieldline.example.com`. Makes upload and download links absolute, is the base for job links in webhook payloads, and is the base for calendar feed links. Without it, calendar links use the request's own address (and `X-Forwarded-Proto` and `X-Forwarded-Host` when a proxy sends them). Trailing slashes are removed. |
| `FIELDLINE_TOKEN_TTL_SECONDS` | `3600` | Lifetime of an access token, in seconds. Clients refresh before it ends. |
| `FIELDLINE_REFRESH_TTL_DAYS` | `30` | How long a person's refresh token lasts (a signed-in device). Each refresh extends it. Must be a positive number of days. |
| `FIELDLINE_RUN_WORKERS` | `true` | Set to `false` to run the API only. Without workers in a process, that process does not deliver webhooks or email, relay events, check SLAs or run cleanup. Any value other than `false` keeps them on. |
| `LOG_LEVEL` | `info` | How much goes to the JSON log on standard output: `debug` (or `trace`), `info`, `warn`, `error` (or `fatal`), or `silent`. |
| `FIELDLINE_TEST_HOOKS` | unset | Set to `1` to enable the `/_test` endpoints that the API suite uses. Never set it on a real install. |

## Database and pages

Only `DATABASE_URL` is needed. Pages are compiled into the binary by `npm run go:build`. There is no setting for them.

## File storage

These settings are saved in the database on the first start, and they choose the back-end for photos and documents at that point. After that, changing them has no effect on the active back-end. Use **Operations > File storage** to switch. Files already saved stay where they are.

| Variable | Default | What it does |
|---|---|---|
| `FIELDLINE_STORAGE` | `local`, or `s3` when `S3_ENDPOINT` and `S3_BUCKET` are both set | Back-end on first start: `local`, `s3` or `ftp`. `s3` without the S3 settings, or `ftp` without `FTP_HOST`, is refused. FTP is never chosen by default: set `ftp` here. |
| `FIELDLINE_FILES_DIR` | `./data/files` | Folder for local disk storage. Relative paths are from the working directory of the process. |
| `S3_ENDPOINT` | empty | S3-compatible endpoint, such as `https://s3.example.com`. Together with `S3_BUCKET`, it selects S3 storage. |
| `S3_BUCKET` | empty | Bucket name. |
| `S3_REGION` | `us-east-1` | Region sent to the S3 API. |
| `S3_ACCESS_KEY_ID` | empty | Access key for the bucket. Stored encrypted once saved. |
| `S3_SECRET_ACCESS_KEY` | empty | Secret for the bucket. Stored encrypted once saved. |
| `S3_FORCE_PATH_STYLE` | `true` | Path-style addressing. Set anything other than `true` to use virtual-host style. |
| `S3_PUBLIC_ENDPOINT` | empty | Endpoint browsers use for signed upload and download links, when it differs from `S3_ENDPOINT`. |
| `S3_PRESIGN_SECONDS` | `900` | Lifetime of signed upload and download links, in seconds. |
| `FTP_HOST` | empty | FTP or FTPS server host. Required for FTP storage. It does not select FTP by itself: also set `FIELDLINE_STORAGE=ftp`. |
| `FTP_PORT` | `21` | FTP port. |
| `FTP_USER` | `anonymous` | FTP user name. |
| `FTP_PASSWORD` | empty | FTP password. Stored encrypted once saved. |
| `FTP_DIR` | `/` | Folder on the FTP server, for example `/fieldline`. |
| `FTP_TLS` | `none` | `none` (plain FTP), `explicit` (FTPS, AUTH TLS) or `implicit` (FTPS on a TLS port). |
| `FTP_TLS_SKIP_VERIFY` | `false` | Set to `true` to accept a self-signed FTPS certificate. |

## Address lookup

| Variable | Default | What it does |
|---|---|---|
| `FIELDLINE_GEOCODE_COUNTRY` | `US` | ISO country code. Address suggestions outside it are dropped. US Census lookups run only for `US`. See [Operations: address lookup](operations.md#address-lookup). |

## Outbound network safety

These apply to webhook and action target URLs, the URLs that inbound integrations check, the mail server, and S3 or FTP storage. See [Outbound network safety](operations.md#outbound-network-safety) and [Security](security.md#outbound-network-guard).

| Variable | Default | What it does |
|---|---|---|
| `FIELDLINE_OUTBOUND_PRIVATE` | `allow` | `allow` lets outbound connections reach loopback and private networks. `block` refuses `127.0.0.0/8`, `::1`, `10/8`, `172.16/12`, `192.168/16` and `fc00::/7`. Link-local and cloud metadata addresses are refused in both modes. Any other value is refused at start. |
| `FIELDLINE_TRUSTED_PROXIES` | empty | Reverse proxies whose `X-Forwarded-For` header is believed for sign-in rate limits: comma-separated IP addresses and CIDR ranges, such as `127.0.0.1` or `10.0.0.0/8`. Empty: the header is ignored and the connection's address is used. See [Security](security.md#rate-limits-on-sign-in). |
| `FIELDLINE_OUTBOUND_ALLOW` | empty | With `block`: a comma-separated list of IP addresses, CIDR ranges and host names that stay reachable, such as `10.20.0.0/16,mail.corp.example,*.erp.corp.example`. It never opens the always-refused ranges. Ignored when `FIELDLINE_OUTBOUND_PRIVATE` is `allow`. |

## Older names

Each `FIELDLINE_*` variable also accepts its old `JMS_*` name, for example `JMS_TOKEN_SECRET` for `FIELDLINE_TOKEN_SECRET`. The new name wins when both are set. The server logs one deprecation warning per old name it had to use. Rename them in `.env` when convenient. See [Upgrading](../upgrading.md#environment-variables).

## Test settings

These are read by the API suite, not by the server. They are not needed for an install.

| Variable | Default | What it does |
|---|---|---|
| `TEST_DATABASE_URL` | `postgres://fieldline:fieldline_dev_password@127.0.0.1:57010/fieldline_test` in `vitest.config.ts` | Test database. The suite refuses any database whose name is not `fieldline_test` (or `fieldline_test_N`). It does not read `.env`. |
| `TEST_STORAGE` | `local` | Set to `s3` to run the storage tests against an S3-compatible server. CI does not run this mode. |
| `TEST_S3_ENDPOINT` | `http://127.0.0.1:57020` | S3 endpoint for `TEST_STORAGE=s3`. |
| `TEST_S3_BUCKET`, `TEST_S3_ACCESS_KEY_ID`, `TEST_S3_SECRET_ACCESS_KEY` | `fieldline-test-attachments`, `fieldline`, the dev password | Credentials and bucket for the S3 test mode. |
| `TEST_PORT_BASE` | `57300` | First of ten ports the suite may use. The range must stay within 57000 to 57500. |

## Related pages

- [Installation](installation.md): the order to set these up in.
- [Security](security.md): what the token secret, the outbound settings and the rate limits protect.
- [Operations](operations.md): the settings in the Operations page, and their effect.
- [Development](development.md): running the test suites.
- [Troubleshooting](troubleshooting.md): what the common startup errors mean.
