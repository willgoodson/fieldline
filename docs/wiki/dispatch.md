# Dispatch

Page: `/board/`. For admins, dispatchers, department leads and read-only users. Read-only users can look but not change anything. Field technicians and contractors use the [Field app](field-app.md).

## Read the board

The board has three parts:

- **Needs scheduling**: open jobs with no live crew booking. The count is in brackets.
- The crew grid: one row per active crew, one column per day of the week.
- The map: jobs on a map, coloured by priority. A ring marks an unscheduled job.

The board updates by itself. **Refresh** in the top bar reloads it now.

Weekend columns are shaded. A crew from another company shows a **contractor** badge.

### Change the week

- **‹** and **›** move one week.
- **Today** returns to this week.

### Narrow the view

- **Department**: show only crews and jobs for one department.
- **Search job # or title**: hides cards that don't match. It filters the queue too.
- **Sort by urgency**: sorts **Needs scheduling** by priority and SLA.

### Use the map

Select a marker to open the job. Hover for the number and title. Marker colours:

- Emergency, High, Normal, Low by priority.
- A filled marker is booked. A ring is unscheduled.

A job with no map location is not shown.

## Create a job

1. Select **Create job…**. It needs the `jobs:write` permission.
2. Pick the **Job type**.
3. Set **Priority**, or leave **Job type default**.
4. Enter a **Title**.
5. Optional: add **Notes**, **Street**, **City** and **State**.
6. Click the small map to place the job. Click again to move the pin.
7. Optional: open **Job details** and fill in fields. Workflow steps ask for them later if you skip them.
8. Select **Create job**.

The job opens in the drawer. Without a map pin, the job has no map location. The field app's directions need one.

If **Create job…** says there are no job types, add one under **Workflows**. See [Workflows and forms](workflows-and-forms.md).

## Book a crew

Pick one way:

- Drag a job card from **Needs scheduling** onto a crew's day.
- Select **Book crew…** on a card, or in the job drawer.

In the **Book crew** dialog:

1. Check the **Crew**, **Date** and **Start**.
2. Set **Hours**. The default is 3.
3. Optional: add **Notes**.
4. Select **Book crew**.

A warning appears if the crew is double-booked. The booking still goes through.

If the crew belongs to a different company than the job, a dialog asks you to confirm the move. Confirm to move the job to that company.

## Move a booking

Drag the booking card to another crew or day. It keeps its time of day and length. A message appears if someone else changed it first. The board reloads.

To change the time or notes, open the job and use **Change booking…** on the [work order page](work-orders.md).

## Cancel a booking

1. Open the job.
2. Under **Crew bookings**, select **Cancel booking…**.
3. Confirm with **Cancel booking**. **Keep booking** backs out.

The job returns to **Needs scheduling**.

## Plan a route

**Plan route…** appears in a crew's day cell when it has two or more scheduled bookings.

1. Select **Plan route…**.
2. Read the suggested order and the distance saved.
3. Select **Apply order** to re-time the bookings.

Distances are straight lines, so they compare orders. They are not drive times. Only bookings still **scheduled** are re-timed.

## Use the job drawer

Select any card or marker. The drawer opens on the right. **Open full job page →** goes to the [work order page](work-orders.md). Close the drawer with the close button or Escape.

The drawer holds:

- Summary: type, stage, priority, SLA due, address, external records.
- **Job details**, with **Edit details…**.
- **Crew bookings**, with **Book crew…** and **Cancel booking…**.
- **Next steps**: workflow buttons. A blocked step lists why. A step that needs input opens a dialog for it.
- **Open holds**: **Clear hold** and **Put on hold**. See [Work orders](work-orders.md).
- **Time & materials**.
- **History**: the last 15 events.
- **Tasks**: **Start task**, **Mark done**, **Reopen task**.
- **Notes**.

## Review time and materials

Admins, dispatchers and department leads review T&M. Crews enter it from the field app.

The **T&M to review** link shows when entries are waiting. The badge shows how many.

1. Select **T&M to review**.
2. Tick the rows, or tick **Select all**.
3. Select **Approve selected**.
4. To reject, select **Reject selected…**, enter the reason and select **Reject entries**. The person who entered them sees the reason.

Select a job number to open that job.

You can also review one entry at a time. In the drawer, use **Approve entry**, **Reject…** or **Reopen for review…**.

Approved entries go to billing and contractor pay. Only an admin can approve their own entries.
