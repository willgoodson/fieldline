# People and crews

Page: `/people/`. It needs the `admin:config` permission. Managing people also needs `admin:clients`. Without it, the **People** tab is empty and **Add person…** is off.

The tabs are **People**, **Crews**, **Departments** and **Companies**. Each shows a count.

How they fit together:

- **Company:** who a person or crew works for, your own company or a contractor company. Contractor people and crews see only the jobs given to their company.
- **Crew:** a team that gets booked on jobs. Field people join a crew and see the crew's jobs in the field app.
- **Department:** a part of the office that owns workflow steps (scheduling, QA, billing). Department leads run their departments' jobs. Field people usually need no department.

A contractor's technician is still a field technician: add them with **Works for** set to the contractor company and **What they do** set to **Field work**.

## Add a company

Companies come first. Contractors must belong to a contractor company.

1. Open the **Companies** tab.
2. Select **Add company…**.
3. Enter the **Name**. The **Key** is under **Advanced**; it can't change later.
4. Set **Kind** to **Contractor** or **Internal (your own company)**.
5. Select **Add company**.

Select **Rename company…** to change the name. **Delete company…** is refused while anything uses the company.

## Add a department

Departments own workflow stages and tasks.

1. Open the **Departments** tab.
2. Select **Add department…**.
3. Enter the **Name**. The **Key** is under **Advanced**; it can't change later.
4. Select **Add department**.

**Rename department…** changes the name only. **Delete department…** is refused while anything uses it.

## Add a person

1. Open the **People** tab.
2. Select **Add person…**.
3. Enter the **Name**.
4. Pick who they **Work for**: your company or a contractor company.
5. Pick **What they do**. Contractor people can only do field work.
6. For a **Department lead**, tick the departments they run. For in-house field work, departments are optional: open **Limit to departments (optional)** to limit which workflow steps they can do.
7. Optional: open **Permissions (advanced)** to change what the role sets by default.
8. Select **Add person**.
9. For field work, open **Crews** and add the person to their crew.

The **Sign-in details** dialog shows a Client ID and a secret once. Select **Copy both**, then **Close**. People normally sign in with a password or a code instead. See below.

Each row has **Edit…** and **More**. Use **Edit…** to change role, company, departments or permissions later. The other actions below are under **More**, which also has **Copy client ID**. Use **Search name, role, company…** to find someone. Tick **Show deactivated people** to list people who are off.

## Set or reset a password

1. On the person's row, select **More**, then **Set password…**. If they have one, it says **Reset password…**.
2. Check the **Login name**.
3. Enter the **New password**. It needs at least 10 characters.
4. Enter it again in **Confirm password**.
5. Select **Set password** (or **Reset password**).

Tell the person the password yourself. It is not shown again. Setting a password signs them out everywhere.

## Issue a sign-in code

1. On the person's row, select **More**, then **Issue sign-in code…**.
2. Select **Copy link** or **Copy code**, then send it. Or read the code to them.
3. Select **Close**.

The code is shown once. It works once and expires after 24 hours. Issuing a new code cancels the old one.

## See and end a person's sessions

1. On the person's row, select **More**, then **View devices…**.
2. The list shows each device, when it signed in and when it was last used.
3. Select **Sign out device…** for one device, or **Sign out everywhere…** for all.

Signing out takes effect at once.

## Reset a secret

On the row, select **More**, then **Reset secret…**. The old secret stops working and the person is signed out everywhere. The new secret is shown once.

## Deactivate or reactivate a person

On the row, select **More**, then **Deactivate person…**. The person can't sign in and is signed out everywhere. History stays. **Reactivate person…** reverses it. You can't deactivate yourself.

## Add a crew

1. Open the **Crews** tab.
2. Select **Add crew…**.
3. Enter the **Name**. The **Key** is under **Advanced**; it can't change later.
4. Pick the **Company** and **Department**.
5. Select **Add crew**.

## Put people on a crew

1. On the crew card, select **+ Add person**.
2. Pick a name, then select **Add to crew**.

The list shows active field technicians (including contractor technicians) from the crew's company; office roles are not listed. A toast confirms who was added. Technicians see jobs booked to their crews. A crew with no members reaches no one in the field app.

Each member has a **More** menu:

- **Make crew lead** or **Remove lead role** sets the crew lead.
- **Remove from crew…** takes the person off.

## Change or retire a crew

These are under **More** at the top right of the crew card:

- **Edit crew…** changes the name and department.
- **Deactivate crew…** stops new bookings. Existing bookings stay. It is refused while the crew has live bookings. **Reactivate crew** reverses it.
- **Delete crew…** works only for a crew that was never booked.
