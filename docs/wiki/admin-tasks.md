# Admin tasks

Admin tasks covers backups, restores, upgrades, and the roles and permissions that control access.

## Back up

Back up two things together, and keep the server's `.env` safe.

1. **The database.** Use `pg_dump` on the PostgreSQL database named in `DATABASE_URL`. For example:

   ```bash
   pg_dump "$DATABASE_URL" -Fc -f fieldline.dump
   ```

2. **The file storage location.** Where it is depends on **File storage** in `/ops/`:
   - **Local disk**: copy the folder. The default is `./data/files` (`FIELDLINE_FILES_DIR`).
   - **S3-compatible**: back up the bucket.
   - **FTP / FTPS**: back up the folder on the FTP server.

   If you switched back-ends, files from earlier stay where they were saved. Back up every location in use.

3. **The token secret** (`FIELDLINE_TOKEN_SECRET` in `.env`). Storage credentials are encrypted with a key from it. Sign-in codes depend on it too. If you lose it, enter the storage credentials again and issue new codes.

The database and the files must match. Take them close together.

## Restore

1. Stop the server.
2. Restore the database with `pg_restore`.
3. Restore the files to the same location.
4. Put the same `FIELDLINE_TOKEN_SECRET` in `.env`.
5. Start the server.

## Upgrade

1. Back up.
2. Get the new code and run `npm install && npm run fe:install`.
3. Run `npm run go:build`.
4. Restart `npm run serve`. The server applies new database migrations when it starts.

For the move from the old Field JMS names, see [upgrading](../upgrading.md).

## Roles

Pick a role when you add a person. It sets default permissions. Change them under **Permissions** on the person if needed. Admins have every permission.

| Role | Home | What it can do |
|---|---|---|
| **Admin** | Workflows | Everything: setup, workflows, forms, operations, dispatch, T&M review. |
| **Dispatcher** | Dispatch | Create jobs, book crews, move jobs on, review T&M, SLA reports. |
| **Department lead** | Dispatch | Like a dispatcher, but acts only on jobs whose stage is in their departments. |
| **Field technician** | Field app | Works jobs booked to their crew: steps, checklist, forms, photos, notes, holds, T&M. Edits only job notes and details. |
| **Contractor** | Field app | Like a technician, but sees only jobs assigned to their company. Must belong to a contractor company. |
| **Read only** | Dispatch | Looks at jobs and reports. Changes nothing. |
| **Service (integration)** | none | Another system using the API. Has no password or sign-in code. |

A technician can lift only holds they added. Holds added by the office or a workflow need the office to clear them.

Default permissions:

| Role | Permissions |
|---|---|
| Field technician, Contractor | `jobs:read`, `jobs:write`, `jobs:transition` |
| Dispatcher, Department lead | the above plus `events:read`, `reports:read` |
| Read only | `jobs:read`, `events:read`, `reports:read` |
| Service | `jobs:read`, `jobs:write`, `jobs:transition`, `events:read` |
| Admin | all |

All permissions: `jobs:read`, `jobs:write`, `jobs:transition`, `events:read`, `webhooks:manage`, `admin:config`, `admin:clients`, `reports:read`, `integrations:manage`.

Page access:

| Page | Needs |
|---|---|
| **Dispatch**, **Work orders** | Admin, Dispatcher, Department lead or Read only |
| **Workflows**, **People** | `admin:config` |
| **Operations** | Any of `reports:read`, `integrations:manage`, `webhooks:manage`, `admin:config` |
| **Field app** | `jobs:read` |

The top bar links only to the pages a person can use. If someone opens a page their role can't use (from a bookmark or a shared link), they stay signed in and see **Not available for your role**, with one sentence about who the page is for and a link to their own home page. The sign-in form appears only when nobody is signed in.

## Related pages

- [Installation](installation.md)
- [Operations](operations.md)
- [Security](security.md)
- [People and crews](people-and-crews.md)
- [Releases and versioning](releases-and-versioning.md)
- [Upgrading from Field JMS](../upgrading.md)
