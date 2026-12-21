# Getting started

This guide takes a new admin from a fresh clone to a first job. It takes about 15 minutes.

![Fieldline sign-in page](../images/sign-in.png)


## Before you start

| You need | Why |
|---|---|
| Go 1.27 or newer | Builds the server. The version is in `go.mod`. |
| Node.js 22.9 or newer | Builds the web pages and runs the npm scripts. |
| podman-compose | Runs PostgreSQL with PostGIS and the dev file store. |
| Internet access | Browsers load map tiles from OpenStreetMap, and address search calls public services. See [Operations](operations.md#address-lookup). |

## 1. Install and start

Run these in the repository folder:

```bash
npm install
npm run fe:install
cp .env.example .env
npm run db:up
npm run go:build
npm run serve
```

What each step does:

| Command | Result |
|---|---|
| `npm run db:up` | Starts PostgreSQL on port 57010 and the file store on port 57020. |
| `npm run go:build` | Builds the web pages, then the server into `bin/fieldline`. |
| `npm run serve` | Applies database migrations and starts the server on port 57000. |

Check that the server is up at http://127.0.0.1:57000/health. It answers `{"status":"ok"}`.

To stop the server, press Ctrl+C. To stop the database and file store, run `npm run db:down`.

The `.env` file holds the settings. The defaults are for local development only. Change `FIELDLINE_TOKEN_SECRET` and the database password before anyone else uses the install. See [Operations](operations.md#settings).

## 2. Create the first admin

A new install has no admin. Until one exists, every page sends you to `/welcome/`.

1. Open http://127.0.0.1:57000 in a browser.
2. Under **Organization**, enter the **Organization name**.
3. Under **First admin**, enter **Your name** and a **Login name**. Use 3 to 64 characters: letters, digits and `. _ @ + -`.
4. Enter a **Password** of at least 10 characters. Enter it again in **Confirm password**.
5. Under **Starting point**, leave the box ticked to load the fiber starter set. Untick it to start empty.
6. Select **Create admin account**.

You are signed in and sent to `/people/`.

The starter set adds departments, job types, workflows, forms and T&M codes for fiber work: Residential Drop Install, Fiber Cut / Outage, Underground Bore, Aerial Strand & Lash, Fiber Splicing, Acceptance Testing and FTTH Build Project. You can change all of it later. See [Workflows and forms](workflows-and-forms.md).

After the admin exists, `/welcome/` goes to the sign-in page.

## 3. Sign in

1. Open `/signin/`.
2. Enter your **Login name** and **Password**.
3. Leave **Keep me signed in on this device** ticked. Untick it on a shared computer.
4. Select **Sign in**.

You land on the home page for your role:

| Role | Home page |
|---|---|
| Admin | Workflows (`/admin/`) |
| Dispatcher, Department lead, Read only | Dispatch (`/board/`) |
| Field technician, Field technician (contractor) | Field app (`/portal/`) |

If a page sent you to sign in, you go back to that page after signing in.

Two other ways to sign in are on the same page:

- **Sign-in code**: an admin gives you a code or a link. The code works once, on one device, and expires after 24 hours. Five wrong tries lock it. Open the link (it opens on the code), or select **Sign-in code** at the top of the sign-in card and type the code.
- **Client ID and secret**: for service clients and some older accounts. Open **Sign in with a client ID and secret instead**.

## 4. Add your team

Go to **People** (`/people/`) and add the people who will use Fieldline. Create crews for the field teams and, if you use contractors, their companies. Each person gets a role that sets what they can do. See [People and crews](people-and-crews.md).

If you started with an empty install, create departments and job types under **Workflows** first. Dispatch needs a job type before you can create a job.

## 5. Create a first job

1. Open **Dispatch** (`/board/`).
2. Select **Create job…**.
3. Pick a **Job type** and enter a **Title**.
4. In **Street**, type at least 3 characters and pick a suggestion. Or click the map to place the pin. Routing and the field app's directions need a map location.
5. Select **Create job**.

The job opens in the drawer. To send a crew, select **Book crew…** on the job, pick a **Crew**, a **Date** and a **Start**, then select **Book crew**. Full steps are in [Dispatch](dispatch.md#create-a-job).

## 6. What to do next

| Goal | Read |
|---|---|
| Add people, passwords and crews | [People and crews](people-and-crews.md) |
| Change workflows, job types and forms | [Workflows and forms](workflows-and-forms.md) |
| Find, edit and move jobs | [Work orders](work-orders.md) |
| Set up the field app on phones | [Field app](field-app.md) |
| Connect another system or read SLA reports | [Operations](operations.md) and [API](api.md) |
| Back up, upgrade and manage roles | [Admin tasks](admin-tasks.md) |

## Everyday controls

- **Theme**: the button at the top right cycles through automatic (follows the device), light and dark. The choice is saved in each browser.
- **Pages**: the top bar links to **Dispatch**, **Work orders**, **Workflows**, **Operations**, **People** and **Field app**. A page your role can't use says so. Field technicians and contractors see no page links.
- **Home**: select the Fieldline name to go to your home page.
- **Sign out**: select **Sign out** in the top bar.

## Related pages

- [Installation](installation.md)
- [Configuration](configuration.md)
- [People and crews](people-and-crews.md)
- [Dispatch](dispatch.md)
- [Work orders](work-orders.md)
- [Workflows and forms](workflows-and-forms.md)
- [Admin tasks](admin-tasks.md)
- [Troubleshooting](troubleshooting.md)
