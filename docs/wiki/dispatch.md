# Dispatch

Dispatch is the office board where dispatchers book crews, move bookings, plan routes and review time and materials.

![Dispatch board](../images/dispatch-board.png)

Page: `/board/`. For admins, dispatchers, department leads and read-only users. Read-only users can look but not change anything: the board shows them no booking, moving or step buttons, and the job drawer says **Read-only access**. A department lead changes only jobs that are with one of their departments; on other jobs the drawer says the job is with another department and shows no buttons for it. Field technicians and contractors use the [Field app](field-app.md).

## Read the board

The board has two parts side by side:

- **Needs scheduling** on the left: open jobs with no live crew booking, with the count next to the heading. Under it, a line says how many are overdue and how many are on hold.
- On the right, the **Schedule** (one row per active crew, one column per day of the week) or the **Map**. Switch with **Schedule** and **Map** in the toolbar. The board remembers your choice.

Each card shows the job title, its short number (such as `#000123`) and its type. Emergency and high priority jobs have a coloured bar and say **Emergency** or **High**. A chip appears only when something needs attention: the SLA is overdue or close, the job is on hold, or the crew is en route or on site. Hover over a card to see its full number, stage and SLA due time.

Jobs on hold are folded away under **On hold** at the bottom of the queue. Open it to see them.

The board updates by itself. **Refresh** in the top bar reloads it now.

Today's column is tinted and marked **Today**. Weekend columns are shaded. A crew from another company shows a **Contractor** badge. Each crew row shows its department, how many people it has and its bookings this week.

### Change the week

- **‹** and **›** move one week.
- **Today** returns to this week. It is greyed out while you are on this week.

### Narrow the view

- **All departments**: pick one department to show only its crews and jobs.
- **Find a job (# or title)**: hides cards that don't match, in the queue and on the schedule. Press **/** to jump to it and **Escape** to clear it.
  - Press **Enter** to open the job when only one matches, or when you type its number (the last digits are enough, such as `123`). If no job on this week's board matches, Enter looks across all jobs.
- The sort menu above the queue: **Most urgent first** (overdue first, then by priority and SLA) or **Newest first**. The board remembers your choice.

### Use the map

Select **Map** in the toolbar. Select a marker to open the job. Hover for the number and title. Marker colours:

- Emergency, High, Normal, Low by priority.
- A filled marker is booked. A ring is unscheduled.

A job with no map location is not shown. The legend says how many jobs have none.

## Create a job

1. Select **Create job…**. It needs the `jobs:write` permission.
2. Enter a **Title**.
3. Pick the **Job type**.
4. Set **Priority**, or leave **Job type default**.
5. Optional: add **Notes**.
6. Under **Where**, start typing the **Street** and pick a suggestion. That fills the address and drops a pin. Or click the small map to place the pin. Click again, or drag the pin, to move it.
7. Optional: open **Job details** and fill in fields. Workflow steps ask for them later if you skip them.
8. Select **Create job**.

The job opens in the drawer. Without a map pin, the job has no map location. The field app's directions need one.

If **Create job…** says there are no job types, add one under **Workflows**. See [Workflows and forms](workflows-and-forms.md).

## Book a crew

Pick one way:

- Drag a job card from **Needs scheduling** onto a crew's day.
- Point at a card in the queue and select **Book crew…**. On a touch screen the button is always shown.
- Open the job. When it has no crew, **Book crew…** is its main next step.

In the **Book crew** dialog:

1. Choose the **Crew**. Crews in the job's department are listed first, and one of them is picked for you. If no crew is in the job's department, you choose.
2. Check the **Date** and **Start**. Under them, the dialog says what that crew already has booked that day. The start is set to just after their last booking (8:00 on a free day), and never to a time that has already passed today. Late in the day, it suggests the next morning.
3. Set **Hours**. The default is 3.
4. Optional: select **Add a note for the crew** and write it. It goes to the job's notes.
5. Select **Book crew**.

If the time overlaps one of the crew's bookings, the dialog says so before you book. The booking still goes through, and a message names the other jobs.

If the crew belongs to a different company than the job, a dialog asks you to confirm the move. Confirm to move the job to that company.

## Move a booking

Pick one way:

- Point at a booking on the schedule (or tab to it) and select **Move…**. On a touch screen the button is always shown.
- Open the job and select **Move…** next to the booking under **Crew**.
- Drag the booking card to another crew or day. It keeps its time of day.

The **Move booking** dialog asks for the **Crew**, **Date** and **Start**. The booking keeps its length, and the dialog says what the crew already has that day. Select **Move booking**.

After a move, a bar at the bottom left says where the booking went, with **Undo** to put it back. It goes away after 15 seconds. A message appears if someone else changed the booking first. The board reloads.

To change the time or notes, open the job and use **Change booking…** on the [work order page](work-orders.md).

## Cancel a booking

1. Open the job.
2. Under **Crew**, select **Cancel booking…**.
3. Confirm with **Cancel booking**. **Keep booking** backs out.

The job returns to **Needs scheduling**.

## Plan a route

**Plan route…** appears in a crew's day cell when it has two or more scheduled bookings.

1. Select **Plan route…**.
2. Read the suggested order and the distance saved.
3. Select **Apply order** to re-time the bookings.

Distances are straight lines, so they compare orders. They are not drive times. Only bookings still **scheduled** are re-timed.

## Use the job drawer

Select any card or marker, or press Enter on a card. The drawer opens on the right and focus moves to the job's title. Escape closes it and puts focus back on the card. Its header shows the job number, title, priority, stage, SLA and whether it is on hold. Close the drawer with the close button or Escape.

The drawer has four tabs.

**Overview**, for what you act on:

- **Next step**: the workflow steps as buttons. The main one is the first step that can run now, the same as on the job page; a step that first asks you to fill in fields follows it, with a line saying which fields. A job with no crew and no step ready to run shows **Book crew…** first. Steps that can't run yet are folded under a line such as "Dispatch crew is waiting". Open it to see why. A step that needs input opens a dialog for it. Steps that cancel the job, such as **Cancel / false alarm…**, are small red links at the bottom and ask before they run.
- **Crew**: the bookings, with **Move…**, **Cancel booking…** and **Book another crew…**. It only shows once the job has a booking.
- **Holds**: see [Handle a hold](#handle-a-hold).
- **About**: type, stage and department, SLA due, address, external records and the job's notes text.
- **Job details**: how many fields are filled. Open it to see them and to use **Edit details…**.
- **Tasks**, when the job has any: **Start task**, **Mark done**, **Reopen task**.
- **Open full job page →** goes to the [work order page](work-orders.md).

**Notes**: the job's notes thread.

**T&M**: time and materials on the job. The tab shows how many entries wait for review.

**History**: the latest 30 events, newest first.

## Handle a hold

Open the job. Under **Holds**:

- Each open hold shows its type, the reason, how long ago it was added and when it is expected to clear. Select **Clear hold** when it is resolved.
- To add one, select **Put on hold…**. Pick or type the **Hold type**, such as **Locate pending**. Optional: add a **Reason** and the date it is **Expected to clear**. Select **Put on hold**.

A job on hold moves to **On hold** at the bottom of the queue. Its card shows the hold type. See [Work orders](work-orders.md).

## Review time and materials

Admins, dispatchers and department leads review T&M. Crews enter it from the field app.

The **T&M to review** link shows when entries are waiting. The badge shows how many.

1. Select **T&M to review**.
2. Tick the rows, or tick **Select all**. **Approve** and **Reject…** work once something is ticked, and show how many are.
3. Select **Approve**.
4. To reject, select **Reject…**, enter the reason and select **Reject entries**. The person who entered them sees the reason.

Select a job number to open that job.

You can also review one entry at a time. In the drawer's **T&M** tab, use **Approve**, **Reject…** or **Reopen for review…**.

Approved entries go to billing and contractor pay. Only an admin can approve their own entries.

## Related pages

- [Work orders](work-orders.md)
- [Field app](field-app.md)
- [Workflows and forms](workflows-and-forms.md)
- [People and crews](people-and-crews.md)
- [Glossary](glossary.md)
