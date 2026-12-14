# Getting started

## Set up a new install

A new install has no admin. Every page sends you to `/welcome/` until you create one.

1. Open the server address in a browser.
2. Under **Organization**, enter the **Organization name**.
3. Under **First admin**, enter **Your name** and a **Login name**. Use 3 to 64 characters: letters, digits and `. _ @ + -`.
4. Enter a **Password** of at least 10 characters. Enter it again in **Confirm password**.
5. Under **Starting point**, leave the starter set ticked, or untick it to start empty.
6. Select **Create admin account**.

You are signed in and sent to `/people/` to add people. See [People and crews](people-and-crews.md).

The starter set adds departments, job types, workflows, forms and T&M codes for fiber work. It includes Residential Drop Install, Fiber Cut / Outage, Underground Bore, Aerial Strand & Lash, Fiber Splicing, Acceptance Testing and FTTH Build Project. You can change all of it later. See [Workflows and forms](workflows-and-forms.md).

Once an admin exists, `/welcome/` goes to the sign-in page.

## Sign in with a password

1. Open `/signin/`.
2. Enter your **Login name** and **Password**.
3. Leave **Keep me signed in on this device** ticked to stay signed in. Untick it on a shared computer.
4. Select **Sign in**.

You land on your home page:

| Role | Home page |
|---|---|
| Admin | Workflows (`/admin/`) |
| Dispatcher, Department lead, Read only | Dispatch (`/board/`) |
| Field technician, Contractor | Field app (`/portal/`) |

If a page sent you to sign in, you go back to that page instead.

An admin sets your password. See [People and crews](people-and-crews.md).

## Sign in with a sign-in code

An admin gives you a code or a link. The code works once, on one device, and expires after 24 hours. Five wrong tries lock it.

1. Open the link. It fills in the code. Or open `/signin/` and type the code in **Sign-in code**. The dash is added for you.
2. Optional: enter a **Device name**, such as "Work phone". Admins see it in the device list.
3. Select **Sign in with code**.

## Sign in with a client ID and secret

Service clients and some older accounts use this.

1. On `/signin/`, open **Sign in with a client ID and secret instead**.
2. Enter **Client ID** and **Client secret**.
3. Select **Sign in with client ID**.

## Switch the theme

The theme button is at the top right of every page. Each click cycles through three settings:

- Automatic (follows the device). Shown as a half circle.
- Light. Shown as a sun.
- Dark. Shown as a moon.

The choice is saved per browser.

## Move between pages

The top bar links to **Dispatch**, **Work orders**, **Workflows**, **Operations**, **People** and **Field app**. A page your role can't use says so. Select the Fieldline name to go to your home page. Field technicians and contractors see no page links.

Select **Sign out** to leave.
