# Work orders

Work orders is where you find, import and edit individual jobs, and the job page where each job is worked.

![Work orders list](../images/work-orders.png)

Page: `/workorders/`. For admins, dispatchers, department leads and read-only users.

## Find a job

1. In the search box, type a job number, title, address or external ID, such as `SO-88231`. Results update as you type.
2. To narrow the list, select **Filters**. The button shows how many filters are set.

**Filters** has:

- **Status** boxes: **Open**, **Active**, **Done**, **Cancelled**. Open and Active are ticked to start with.
- **Job type**, **Department**, **Stage**, **Priority**.
- **On hold**: **On hold** or **Not on hold**.
- **SLA**: **Overdue**, or **Due within…**. For the second, set **Due within (hours)**.
- **Booking**: **Booked** or **Needs a crew**.
- **Crew**.
- **Created from** and **Created to**.
- **Sort by** and **Order**.

The filters are in the address, so you can bookmark or share a search. **Clear** (next to **Filters**) resets them.

Only emergency and high priority, overdue or nearly due SLAs, and holds are coloured, so urgent jobs stand out. On a phone each job is a card.

The list shows 50 jobs. Select **Load more** for the next page.

Select **Export CSV** (above the list) to download the current search. It exports the first 5000 jobs.

The columns, in order:

- Display columns: Number, Title, Type, Stage, Department, Status, Priority, SLA due, Overdue, On hold, Hold types, Next booking crew, Next booking start, Next booking end, Address (the whole address as one line), External refs (`system:id`, space separated), Created, Updated and Link.
- Round-trip columns, which are there so the file imports back: **Type key**, **Description**, **Latitude**, **Longitude**, then one `address.<part>` column per address part any job has, then one `customData.<key>` column per job detail.

Address parts use the names the job address uses: `line1`, `line2`, `city`, `state`, `postcode` and `country`. A job saved with `zip`, `postalCode` or `region` is exported as `postcode` or `state`, so each part has one column. Import reads both spellings.

To change jobs in a spreadsheet and import them back, keep the **Number** column. Rows are matched by job number, so every exported job imports back, with or without an external ref.

## Import jobs from a spreadsheet

Use **Import…** (above the list) to create or update many jobs from a CSV file, such as an order list from another system. Each row is one job. A row is matched to a job by its job number or by its external ID, the job's ID in the system the file comes from. A job number updates that job and never creates one; if the row also has an external ID, it is linked to the job. A new external ID creates a job; a known one updates that job. Importing the same file twice changes nothing the second time.

1. Select **Import…** and choose the CSV file. Commas, semicolons and tabs all work.
2. Enter the **External system**, a short lower-case name for where the IDs come from, such as `crm`.
3. Check where each column goes. Columns with familiar headers are matched for you; choose **Leave out** for the rest. The **Goes to** menu is grouped: **Job** (job number, job type, title, description, priority), **Address**, **Location** (latitude, longitude), **External ref** (external ID, or an External refs column) and **Custom data** (the job details of the job types). Columns named `zip`, `postalCode` or `region` go to `postcode` or `state`.
4. Select **Check rows**. Every row is checked as if it were imported, and nothing is saved yet. Each row says **New job**, **Update**, **No change** or what is wrong with it, such as `Latitude "abc" is not a number.` or `Unknown job type "splicing".` followed by the valid job type keys and names. The table scrolls inside the dialog with its header fixed.
5. Select **Import N jobs**. Rows with problems are left out; fix them in the file and import it again.

Things to know:

- A new job needs a job type and a title. For an existing job they can be left out.
- An empty cell leaves that value as it is. Address parts and job details are added to what the job has; the rest of the address and details stay.
- Job details are converted to what the job type expects: numbers, yes/no, and lists (comma-separated, or JSON).
- A finished job is only refused if the row would change it.
- A file from **Export CSV** imports as it is, matched by the **Number** column.
- A job's type can't change through an import. A row whose job type differs from the job's is refused.
- You need permission to create jobs. Technicians and contractors don't see **Import…**.

Dates and times in the CSV are ISO 8601 in UTC (for example `2026-12-15T16:30:00Z`), so spreadsheets and other systems read them the same way everywhere. They are not in your local time zone: convert them if you need local times.

Select a job number or row to open the job. **Create job…** works the same as on the board. See [Dispatch](dispatch.md).

## The job page

The header shows the number, type, title, stage, priority, SLA and holds. **More** (top right) has:

- **Print work order**.
- **Copy link**.
- **Open on the dispatch board**.

**← All work orders** returns to your search with its filters.

Under the header is **Next step**. Beside it, or under it on a phone, are **Crew bookings** and **Holds**.

Below them the job's sections are on tabs:

- **Overview**: **Site** (address, site contact, description and map) and **Job details**. Created and updated times, the map pin's coordinates and the workflow version are under **More about this job**.
- **Tasks**
- **Notes**
- **Photos & forms**
- **Time & materials**
- **Related**: **Related jobs**, **Dependencies** and **External records**.
- **History**

What you can do depends on your role. Read-only users see everything and change nothing.

When you can look at a job but not change it, one line under the job's title says why:

- **You have read-only access. You can view this job but not change it.**
- **Owned by Scheduling & Dispatch. You can view it and add notes, but not change it.** A department lead sees this on a job whose current stage belongs to another department. **Edit job**, **Edit details**, **Put on hold…**, the steps, and **Change…** and **Cancel…** on bookings are then not shown. Tasks of the lead's own departments on that job can still be worked.

## Move a job on

**Next step** shows the workflow steps out of the current stage as buttons. The first ready one is the main button. A step that cancels the job is a red link under the others.

1. Select the step button.
2. If it asks for input, fill in the dialog. The values are saved on the job.
3. Confirm with the step's name.

Steps that can't be taken yet are listed under the buttons with what is missing, for example a form, photos, open tasks or **Install method must be Aerial or Existing conduit**. Fields, options and departments are named as they appear on screen. **Not available to you** means the step isn't yours to take: your role can't take it, the job's current stage belongs to another department, or you have read-only access.

## Edit the job

1. On **Overview**, in **Site**, select **Edit job**.
2. Change **Title**, **Priority**, **Description**, **Address** or **Site contact**.
3. To move the map pin, drag it or click the map. **Remove pin** clears it.
4. Select **Save changes**.

A job whose location is a line or area from GIS keeps it. Only a point pin can be moved here.

Edit job needs an open or active job. Technicians and contractors can't use it.

## Fill in job details

**Job details** shows the fields of the job type. Select **Edit details** to change them, then **Save details**.

## Hold a job

A hold marks a blocker. It pauses the SLA clock.

1. In **Holds**, select **Put on hold…**.
2. Under **Why is it held?**, pick or type a hold type. The list has Locate pending, Permit pending, Customer unavailable, No access, Material backorder, Weather, Safety issue, Needs engineering and Other.
3. Optional: enter a **Reason**.
4. Select **Put on hold**.

Select **Clear** next to a hold when it is sorted. Cleared holds are under **Cleared holds**.

## Add and work tasks

1. On the **Tasks** tab, select **Add task…**.
2. Enter **New task** and pick the **Department**. Optional: set **Due**.
3. Select **Add task**.

Each task has its next step as a button (**Start task**, **Mark done** or **Reopen task**). **More** next to it has:

- The other status changes.
- **Edit task…** changes the title, details, **Assigned to** and **Due**.
- **Cancel task…** keeps it on the job as cancelled. Tasks are never deleted.

## Change a booking

In **Crew bookings**:

- **Change…** sets **Starts** and **Ends**. Select **Save booking**.
- **Cancel…** cancels it. It stays in the history.

Finished and cancelled bookings are under **Past and cancelled bookings**.

To book a crew, select **Book a crew on the dispatch board**. See [Dispatch](dispatch.md).

## Add photos and documents

1. On the **Photos & forms** tab, in **Photos & documents**, select **Add photos** or **Add documents**.
2. Pick one or more files.

Select a photo to view it. Use the arrows or **‹ Previous** and **Next ›** to move through them. **Open file** downloads the original. **Delete photo** and **Delete document** hide a file. The history still shows that it was deleted.

Which file types are accepted is listed in **Accepted photos and documents** on the **File storage** tab. See [Operations](operations.md).

## Submit a form

1. On the **Photos & forms** tab, in **Forms**, open **Pick a form…** and choose one. It lists forms for this job type.
2. Select **Fill in form…**.
3. Fill in the fields and select **Submit form**.

Submitted forms are listed with the date. Open one to read it.

## Record time and materials

1. On the **Time & materials** tab, select **Add entry…**.
2. Pick the **Item** (a T&M code), then set **Quantity** and **Work date**.
3. Optional: set **Crew**, **Worker** and **Notes**.
4. Select **Add entry**.

On a row:

- **Edit entry…** or **Fix entry…** (for a rejected one) changes it. A fixed entry goes back for review.
- **Delete entry…** removes it. You can change or delete an entry until it is approved.
- Reviewers get **Approve entry**, **Reject entry…** and **Reopen for review…**.

If there are no codes, an admin adds them. See [Workflows and forms](workflows-and-forms.md).

## Link external records

**External records** (on the **Related** tab) shows the IDs this job has in other systems.

1. Select **Link record…**.
2. Enter the **System**, such as `bss`, `gis` or `811`, and the **Record id**.
3. Select **Link record**.

**Unlink…** removes a link. The job stays as it is. Updates from that system no longer find it.

## Set a parent job

A project is a parent job with child jobs.

1. On the **Related** tab, in **Related jobs**, select **Set parent job…**.
2. Search for the parent by number or title and select **Find job**.
3. Select **Make parent**.

**Remove parent…** takes the job out of the project. Children are listed with their stage.

## Add dependencies

A job can wait for other jobs. Some workflow steps are blocked until those jobs are done.

1. On the **Related** tab, in **Dependencies**, select **Add dependency…**.
2. Search for the job it waits for and select **Find job**.
3. Select **Add dependency**.

**Waiting for** lists what holds this job up. **Holding up** lists the jobs that wait for this one. **Remove…** removes a link. A cancelled job never counts as done.

## Leave a note

1. On the **Notes** tab, write in **Add a note**.
2. Optional: tick **Office only**. Technicians and contractors can't see it.
3. Select **Post note**. Ctrl+Enter also posts.

You can **Edit note** for 15 minutes after posting. **Delete note…** shows "Note deleted" in its place. Admins can delete any note.

## Read the history

The **History** tab lists every change with who made it. **Show older entries** loads more.

## Print a work order

1. Select **More**, then **Print work order**.
2. Use the browser's print dialog.

The page has a print layout: site, contact, crew, priority, external record IDs, details, tasks, notes, and lines for work done, times and signatures. It always prints in light colours, even in the dark theme.

## Related pages

- [Dispatch](dispatch.md)
- [Workflows and forms](workflows-and-forms.md)
- [Field app](field-app.md)
- [Integrations](integrations.md)
- [Glossary](glossary.md)
