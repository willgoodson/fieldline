# Field app

The field app is the phone app for crews: their day, each job's next step, checklists, photos, forms and time, with or without signal.

![Field app on a phone](../images/field-app-phone.png)

Page: `/portal/`. For field technicians and contractors. Office roles can open it too. It works on a phone and keeps working with no signal.

## Open your day

The side panel has four tabs:

- **Today**: your crew's bookings for today, in route order. The date heading says how many stops are left. The next unfinished stop is a big **Next stop** card with its booking button and **Directions**. The rest follow under **Later today**, and finished or cancelled stops under **Done**. Each card has its stop number, the same as on the map.
- **Upcoming**: bookings in the next 7 days, grouped by day.
- **Open jobs**: open jobs for your crew or company that are not booked to you (they may be booked to another crew). Use **Filter by job # or title** and the stage filter (**All stages**, **Not started**, **In progress**, **Waiting on review**).
- **T&M**: your time and material entries.

**Refresh** reloads. The page also refreshes every minute. Your crew or company name shows under Today's date (on a computer, also in the top bar).

Cards stay plain. They show a coloured edge only for high and emergency priority, and a tag only for **Emergency**, **On hold**, or a due time that is close or past.

If you are on no crew, Today says so: nothing can be booked to you. Ask your admin to add you to a crew.

Select a card to open the job. **← Jobs** returns.

## The job page

From the top:

1. The job's title, its number, type, stage and due time, and the address. **Emergency** and a close or past due time show as tags.
2. **Directions** opens the address in your maps app. **Call** (with the contact's first name) phones the site contact.
3. The **Next step** card.
4. The site contact's note and dispatch's note on your booking, if there are any.
5. Section tabs: **Work**, **Photos**, **Forms**, **Notes** and **More**. A count shows what is left to do, how many photos there are, and how many forms are submitted.

- **Work**: the office's notes, the checklist, **Still missing** and, when the job has a hold or a step you can take, **Workflow steps**. With nothing to show, that card is not there.
- **Photos**: photos and documents.
- **Forms**: submitted forms, drafts, and forms to fill.
- **Notes**: the notes thread.
- **More**: the site contact, the job's details and recent history, the crew booking, and time and materials.

A job always opens on **Work**.

## Work a booking

The **Next stop** card on Today and the **Next step** card on the job show one booking button. Tap it as you go:

1. **On my way**. Dispatch sees you are heading there.
2. **Check in at site**. Tap on arrival. In the Today list the stop then shows a **Checked in** label (**On my way** before that, **Done** after; a stop not yet started shows none). This is the booking check-in; a workflow step with a similar name, such as **Arrived on site**, is a separate job step that comes later.
3. **Finish visit**. Tap when you are done.

A finished stop moves under **Done** with a ✓. Other stops have no button on the list: open the job to use them. The booking is also under **More**, then **Crew booking**.

## Follow the Next step card

The **Next step** card on the job shows the one next thing to do. Tap its button. A bar below it shows how far along you are: green parts are done and the blue part is now. The caption says, for example, **Step 2 of 5 · then Checklist**. The number of steps is worked out from what the job has (booking, safety form, checklist, photos and forms, workflow steps), so it stays the same. A step turns green only when its work is really done: the booking has moved on, the safety form is submitted, the checklist is ticked, nothing is missing, or the workflow step is taken. So after **Check in at site** you are at **Step 3 of 4** until the safety form is in. Workflow steps only the office can take are not counted. The job's subtitle shows **You are on your way** or **You are checked in** next to the stage, because the stage is the office's and does not change when you check in. When there is nothing left for you, the bar is hidden.

The order is:

1. **On my way**, then **Check in at site**.
2. The safety form, if the job needs one. Once you are on site, the card asks for it even when no workflow step is waiting on it.
3. The checklist.
4. Photos and forms the next step needs.
5. The workflow step, such as **Start install** or **Submit for QA**.
6. **Finish visit**.

The hint under the button says what it is for. A step that needs input opens a dialog for it.

## Use the checklist

1. On the **Work** tab, under **Checklist**, tick each item as you finish it. When the Next step card says **Checklist: n left**, tapping it opens the Work tab at the first open item.
2. The header shows how many are done.

Items for other departments are greyed out and say **For** and the department's name. You can't tick them. A ticked item says **Done · tap to untick**; tap it to untick. A tick with no signal shows **Saved · waiting for signal**.

## Take photos and add documents

On the **Photos** tab, under **Photos & documents**:

- **Take photo** opens the camera.
- **Add as-built** and **Add document** pick a file.

While a file uploads, its button says **Uploading…** (or **Uploading 2 of 3…**). Photos are shrunk before upload. With no signal they wait on the phone. Select a photo to view it. **Delete photo** removes it. **Remove from phone…** removes one that never uploaded. A file you uploaded can be removed with **Delete file…**.

On the **Work** tab, **Still missing** lists photos and forms that the next step needs. Each has a button, such as **Take photo**.

## Fill in forms

1. On the **Forms** tab, select **Fill “form name”**.
2. Fill in the fields and select **Submit form**.

Your answers are saved as you type. If you close the form, **Keep this draft?** asks:

- **Keep editing**
- **Discard draft**
- **Keep draft**

A kept draft shows on the button as **Continue “form name” (draft)**. Drafts last 30 days.

Select a submitted form to read it. If it allows, **Submit correction** adds a new version. The first one stays on record.

## Move a job on

On the **Work** tab, under **Workflow steps** (shown only when there is a step for you), select a step button. A blocked step shows **Not yet:** and the reasons.

## Report a problem

1. At the top of the job, select **Actions**, then **Report a problem…**. The menu is not shown on finished or cancelled jobs.
2. Under **What's stopping you?**, pick one: Customer not home / not available, Can't get access, Missing material, Unsafe to work, Weather, Needs engineering / different plan, or Something else.
3. Enter **Details for dispatch**.
4. Select **Put on hold**.

Dispatch sees it right away. You can lift a hold you added with **Clear hold**. Holds added by the office or a workflow need the office to clear them.

## Leave notes

On the **Notes** tab, write in **Add a note** and select **Post note**. Notes are shared with the office and other crews. You can **Edit note** for 15 minutes.

## Record time and materials

1. On the **More** tab, under **Time & materials**, select **Add entry**.
2. Pick the **Code** (it starts on **Choose…**). The **Unit** fills in.
3. Enter **Quantity** and **Work date**. Optional: **Crew**, **Worker** and **Notes**.
4. Select **Add entry**. A missing required field shows a message under it.

With no signal the entry waits on the phone. It shows in the list with **Waiting for signal**, and **Saved on this phone** on the job lists it with every other change that is waiting.

Statuses are submitted, approved and rejected. A rejected entry shows the reviewer's note. Select **Fix entry…** to correct it and send it back. **Edit entry…** and **Delete entry…** work until approved.

The **T&M** tab lists all your entries, including ones saved with no signal, which show first with **Waiting for signal**. Its filter has **Needs attention or waiting**, **Rejected (fix these)**, **Approved (will be paid)** and **Everything**. A red count marks rejected entries.

## See the day on a map

On **Today**, open **Map of today's stops** below the list. Stops are numbered. A dashed line joins them in order. A green dot shows where you are. Select a stop, then **Open job**.

**Directions** on the **Next stop** card opens directions to the next unfinished stop.

The map needs signal the first time. Stops with no location are left off, and a note says so.

## Read alerts

The bell shows unread alerts. Open it to read them. Select an alert to open its job. **Mark all alerts read** clears the count.

An **URGENT** banner stays on screen until you open or dismiss it.

## Add your bookings to your phone's calendar

Above the lists, next to **Refresh**, select **More**, then **Subscribe to calendar** (the same place on a phone and on a desktop). Opening the dialog never makes a link. If there is none, it says **No calendar link yet**; select **Create link**. Then select **Open in calendar app**, or **Copy link** and paste it into your calendar app. If you turn a link off, the dialog shows **No calendar link yet** again. The link starts with the address you are using; if your calendar can't reach it, ask your admin to set the site's public address (`FIELDLINE_PUBLIC_URL`). Your bookings then show beside the rest of your day. The calendar is read only: change bookings in Fieldline, not in the calendar. It needs signal to get the link.

## Work offline

The app keeps the last jobs, steps and forms on the phone. With no signal:

- Booking buttons, steps, form submissions, checklist ticks, notes, holds and T&M entries are saved and sent later.
- Photos and documents wait on the phone.
- A bar under the top bar shows **No signal · n changes saved on this phone**. With signal back it shows **n changes waiting to send**. Tap it (**Try now** or **Send now**) to send now.
- On the job, a **Saved on this phone** box under the Next step card lists what is waiting.

The server's rules still apply when changes are sent. If one is refused, a red box says **n changes were not accepted** and why. Select the job, fix it, then **Dismiss all…** or ✕. For a photo, select **Retry upload**, or discard it.

Today's and tomorrow's jobs are loaded in advance. Cached data is kept for 7 days.

Open the app once with signal after any update. Stay signed in with **Keep me signed in on this device**. The sign-in lasts 30 days by default, but each access token lasts 1 hour. After that, reach signal once before queued changes can send.

## Install on the home screen

The app has an icon and a manifest. It has no install button of its own. Use the browser:

- Android Chrome: open the menu and select **Install app** or **Add to Home screen**.
- iPhone Safari: select Share, then **Add to Home Screen**.

It then opens full screen as **Field app**.

## Related pages

- [Dispatch](dispatch.md)
- [Work orders](work-orders.md)
- [People and crews](people-and-crews.md)
- [Troubleshooting](troubleshooting.md)
