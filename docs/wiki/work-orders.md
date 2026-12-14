# Work orders

Page: `/workorders/`. For admins, dispatchers, department leads and read-only users.

## Find a job

1. In the search box, type a job number, title, address or external ID, such as `SO-88231`. Results update as you type.
2. Pick **Sort** and **Order**.
3. Tick the **Status** boxes: **Open**, **Active**, **Done**, **Cancelled**.
4. For more, select **More filters**.

**More filters** has:

- **Job type**, **Department**, **Stage**, **Priority**.
- **On hold**: **On hold** or **Not on hold**.
- **SLA**: **Overdue**, or **Due within…**. For the second, set **Due within (hours)**.
- **Booking**: **Booked** or **Needs a crew**.
- **Crew**.
- **Created from** and **Created to**.

The filters are in the address, so you can bookmark or share a search. **Clear filters** resets them.

The list shows 50 jobs. Select **Load more** for the next page.

Select **Export CSV** to download the current search. It exports the first 5000 jobs.

Select a job number or row to open the job. **Create job…** works the same as on the board. See [Dispatch](dispatch.md).

## The job page

The header shows the number, type, stage, priority, SLA and holds. Three buttons:

- **Copy link**.
- **Print work order**.
- **Open on the board**.

**← All work orders** returns to your search with its filters.

The main column has these sections, top to bottom:

- **Next steps**
- **Job**
- **Job details**
- **Tasks**
- **Photos & documents**
- **Forms**
- **Time & materials**
- **Notes**
- **History**

The side column has **Holds**, **Crew bookings**, **Site contact**, **External records**, **Related jobs** and **Dependencies**.

What you can do depends on your role. Read-only users see everything and change nothing.

## Move a job on

**Next steps** lists the workflow steps out of the current stage.

1. Select the step button.
2. If it asks for input, fill in the dialog. The values are saved on the job.
3. Confirm with the step's name.

A blocked step lists what is missing, for example a form, photos or open tasks. **Not available to you** means your role can't take that step.

## Edit the job

1. In **Job**, select **Edit job**.
2. Change **Title**, **Priority**, **Notes**, **Address** or **Site contact**.
3. To move the map pin, drag it or click the map. **Remove pin** clears it.
4. Select **Save changes**.

A job whose location is a line or area from GIS keeps it. Only a point pin can be moved here.

Edit job needs an open or active job. Technicians and contractors can't use it.

## Fill in job details

**Job details** shows the fields of the job type. Select **Edit details** to change them, then **Save details**.

## Hold a job

A hold marks a blocker. It pauses the SLA clock.

1. In **Holds**, pick or type a hold type. The list has Locate pending, Permit pending, Customer unavailable, No access, Material backorder, Weather, Safety issue, Needs engineering and Other.
2. Optional: enter a **Reason**.
3. Select **Put on hold**.

Select **Clear hold** when it is sorted. Cleared holds are under **Cleared holds**.

## Add and work tasks

1. In **Tasks**, enter **New task**.
2. Pick the **Department**. Optional: set **Due**.
3. Select **Add task**.

On each task:

- **Start task**, **Mark done**, **Reopen task**.
- **Edit task…** changes the title, details, **Assigned to** and **Due**.
- **Cancel task…** keeps it on the job as cancelled. Tasks are never deleted.

## Change a booking

In **Crew bookings**:

- **Change booking…** sets **Starts**, **Ends** and **Notes for the crew**. Select **Save booking**.
- **Cancel booking…** cancels it. It stays in the history.

To book a crew, select **Book a crew on the dispatch board**. See [Dispatch](dispatch.md).

## Add photos and documents

1. In **Photos & documents**, select **Add photos** or **Add documents**.
2. Pick one or more files.

Select a photo to view it. Use the arrows or **‹ Previous** and **Next ›** to move through them. **Open file** downloads the original. **Delete photo** and **Delete document** hide a file. The history still shows that it was deleted.

Which file types are accepted is listed in **Accepted photos and documents** on the **File storage** tab. See [Operations](operations.md).

## Submit a form

1. In **Forms**, open **Pick a form…** and choose one. It lists forms for this job type.
2. Select **Fill in form…**.
3. Fill in the fields and select **Submit form**.

Submitted forms are listed with the date. Open one to read it.

## Record time and materials

1. In **Time & materials**, select **Add entry…**.
2. Pick the **Item** (a T&M code), then set **Quantity** and **Work date**.
3. Optional: set **Crew**, **Worker** and **Notes**.
4. Select **Add entry**.

On a row:

- **Edit entry…** or **Fix entry…** (for a rejected one) changes it. A fixed entry goes back for review.
- **Delete entry…** removes it. You can change or delete an entry until it is approved.
- Reviewers get **Approve entry**, **Reject entry…** and **Reopen for review…**.

If there are no codes, an admin adds them. See [Workflows and forms](workflows-and-forms.md).

## Link external records

**External records** shows the IDs this job has in other systems.

1. Enter the **System**, such as `bss`, `gis` or `811`, and the **Record id**.
2. Select **Link record**.

**Unlink record…** removes a link. The job stays as it is. Updates from that system no longer find it.

## Set a parent job

A project is a parent job with child jobs.

1. In **Related jobs**, search for the parent by number or title and select **Find job**.
2. Select **Make parent**.

**Remove parent…** takes the job out of the project. Children are listed with their stage.

## Add dependencies

A job can wait for other jobs. Some workflow steps are blocked until those jobs are done.

1. In **Dependencies**, search for the job it waits for and select **Find job**.
2. Select **Add dependency**.

**Waiting for** lists what holds this job up. **Holding up** lists the jobs that wait for this one. **Remove dependency…** removes a link. A cancelled job never counts as done.

## Leave a note

1. In **Notes**, write in **Add a note**.
2. Optional: tick **Office only**. Technicians and contractors can't see it.
3. Select **Post note**. Ctrl+Enter also posts.

You can **Edit note** for 15 minutes after posting. **Delete note…** shows "Note deleted" in its place. Admins can delete any note.

## Read the history

**History** lists every change with who made it. **Show older entries** loads more.

## Print a work order

1. Select **Print work order**.
2. Use the browser's print dialog.

The page has a print layout: site, contact, crew, priority, details, tasks, and lines for work done, times and signatures.
