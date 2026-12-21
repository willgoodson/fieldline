# Installation

Installation covers building the single Fieldline binary, configuring it, running migrations, loading the starter set, and putting it behind a reverse proxy.

Fieldline ships as source. You build one binary, `bin/fieldline`, and run it with PostgreSQL and PostGIS. [Getting started](getting-started.md) walks through the first run on a laptop. This page covers what a real install needs.

## Requirements

| Need | Version or notes |
|---|---|
| Go | 1.27 or newer (`go.mod`). Builds the server. |
| Node.js | 22.9 or newer (`engines` in `package.json`). Builds the web pages and runs the npm scripts. |
| PostgreSQL with PostGIS | The development setup uses `postgis/postgis:17-3.5`, and CI runs the API suite on it. The migrations create the `postgis` and `pg_trgm` extensions, so the role that migrates must be allowed to create them. |
| podman-compose | Only for the development database and file store (`npm run db:up`). |

## 1. Get the code and the dependencies

```bash
npm install            # root tooling: the npm scripts, vitest, typescript
npm run fe:install     # frontend dependencies (npm ci in frontend/)
```

## 2. Configure

```bash
cp .env.example .env
```

Edit `.env` before the first start. The full list is on [Configuration](configuration.md). The values to set for any install other than a laptop:

- `DATABASE_URL`: your PostgreSQL with PostGIS.
- `FIELDLINE_TOKEN_SECRET`: at least 32 random characters. The server refuses to start with a shorter one. Keep it: it also derives the keys that encrypt saved credentials, so [changing it](security.md#encrypted-secrets) breaks them.
- `FIELDLINE_HOST` and `FIELDLINE_PORT`: where to listen. The port must be between 57000 and 57500, and the server refuses other values.
- `FIELDLINE_PUBLIC_URL`: the public address users reach, such as `https://fieldline.example.com`. Set it behind a proxy.
- `FIELDLINE_FILES_DIR` or the `S3_*` / `FTP_*` settings, if you do not want local disk. You can also change file storage later in **Operations > File storage**.

The development `.env.example` values (`dev-only-change-me…`, `fieldline_dev_password`) are for local use only.

## 3. Build the binary

```bash
npm run go:build
```

This runs `npm run fe:build` (Vite builds the pages into `internal/web/dist`), then `go build -o bin/fieldline ./cmd/fieldline`. The pages are embedded in the binary, so the binary is all you deploy from the build. Run `npm run go:build` again after any code change, and after each upgrade.

## 4. Database

For development, `npm run db:up` starts PostgreSQL on port 57010 and a SeaweedFS S3 store on port 57020 with podman-compose. `npm run db:down` stops them and keeps the data.

For anything else, point `DATABASE_URL` at your own PostgreSQL. Create an empty database and a role that owns it. The first migration needs permission to `CREATE EXTENSION postgis`.

## 5. Migrations

```bash
npm run db:migrate
```

Migrations are the numbered SQL files in `migrations/` (`001_foundation.sql` to `015_integration_polling.sql`), embedded in the binary. Each runs in its own transaction and is recorded once. A migration lock stops two processes from migrating at the same time.

`npm run serve` also applies pending migrations before it starts listening, so running `db:migrate` first is optional. Run it on its own when you want to apply the schema change, check it, and then start the new binary. Back up the database first (see [Admin tasks](admin-tasks.md#back-up)).

## 6. Seed the starter set (optional)

```bash
npm run db:seed
npm run db:seed -- --upgrade-workflows   # also publish changed seeded workflows as new versions
```

The seed loads the fiber starter set from `seed/fiber.json`: departments, job types, workflows, forms and T&M codes. It applies migrations first, then runs in one transaction. It is safe to run again. It inserts only what is missing and never overwrites admin changes. With `--upgrade-workflows`, a seeded workflow whose definition differs from its latest version is published as a new version. Jobs already running keep their version.

The first-run page can load the same starter set. See step 2 of [Getting started](getting-started.md#2-create-the-first-admin).

## 7. Run the server

Development:

```bash
npm run serve
```

`npm run serve` reads `.env` through `node --env-file-if-exists`, then runs `bin/fieldline serve`.

Production: the binary reads only the process environment, so load your settings there. For example, with systemd:

```ini
[Service]
EnvironmentFile=/etc/fieldline/fieldline.env
ExecStart=/opt/fieldline/bin/fieldline serve
WorkingDirectory=/opt/fieldline
Restart=on-failure
```

Keep the environment file readable only by the service user, since it holds the token secret and database password.

Check it is up:

- `GET /health` returns `200 {"status":"ok"}` while the process runs.
- `GET /ready` returns `200` when the database answers, and `503` otherwise. Use it for load balancer checks.

The first browser visit goes to `/welcome/` to create the organization and the first admin.

## 8. Run behind a reverse proxy

The server speaks plain HTTP on `FIELDLINE_HOST:FIELDLINE_PORT`. Put a reverse proxy in front for TLS. Keep the server on loopback (`FIELDLINE_HOST=127.0.0.1`) so only the proxy reaches it.

What the code expects from the proxy:

- **`FIELDLINE_PUBLIC_URL`** should be the public `https://` address. It makes upload and download links absolute, and it is the base for job links in webhook payloads.
- **`X-Forwarded-Proto` and `X-Forwarded-Host`.** Calendar feed links use these when `FIELDLINE_PUBLIC_URL` is empty. Pass them through.
- **Client address.** Set `FIELDLINE_TRUSTED_PROXIES` to the proxy's address (for example `127.0.0.1`) and have the proxy set `X-Forwarded-For` (`proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;` in nginx). Sign-in limits then count each user's own address. Without it they count the proxy's address, and all users share one limit: 30 password or sign-in code attempts and 300 refreshes per 15 minutes. See [Security](security.md#rate-limits-on-sign-in) and [Troubleshooting](troubleshooting.md#sign-in).
- **Body size.** For local disk and FTP storage, uploads pass through the server, so the proxy's request-body limit must allow the largest accepted file. The largest type is 60 MB (TIFF). Photos and documents up to that size need a limit of at least 64 MB.
- **Timeouts.** Allow long enough upload times for large files on slow mobile links.

An example nginx location, to adapt. It is not tested in this repository:

```nginx
server {
    listen 443 ssl;
    server_name fieldline.example.com;
    client_max_body_size 64m;

    location / {
        proxy_pass http://127.0.0.1:57000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }
}
```

With S3-compatible storage, uploads and downloads go straight between the browser and the bucket. Then the proxy's body limit matters only for the server's own requests. The bucket needs a CORS rule allowing PUT from the app's address (see [Operations](operations.md#s3-compatible)).

## 9. Upgrade

Follow [Admin tasks](admin-tasks.md#upgrade) for the steps. Read the [upgrade notes](../upgrading.md) for each release before you start, and the [changelog](../../CHANGELOG.md) for the version you are moving to.

## Related pages

- [Getting started](getting-started.md): the first run and first job on a laptop.
- [Configuration](configuration.md): every environment variable.
- [Security](security.md): the token secret, rate limits and outbound rules to know before you expose the server.
- [Admin tasks](admin-tasks.md): backups, restore and upgrades.
- [Troubleshooting](troubleshooting.md): when the server will not start or a migration fails.
- [Development](development.md): building and testing from a clone.
