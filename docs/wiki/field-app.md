# Field app

Page: `/portal/`. For field technicians and contractors. Office roles can open it too. It works on a phone and keeps working with no signal.

## Open your day

The side panel has four tabs:

- **Today**: your crew's bookings for today, in order.
- **Upcoming**: bookings in the next 7 days, grouped by day.
- **Open jobs**: open jobs for your crew or company that are not booked. Use **Filter by job # or title** and the stage filter (**All stages**, **Not started**, **In progress**, **Waiting on review**).
- **T&M**: your time and material entries.

**Refresh** reloads. The page also refreshes every minute. The crew or company name shows in the top bar.

If you are on no crew, nothing is booked to you. Ask an admin to add you to a crew.

Select a card to open the job. **← Back to jobs** returns. **Directions** opens the address in your maps app.

## Work a booking

The card and the job page show one booking button. Tap it as you go:

1. **On my way**. Dispatch sees you are heading there.
2. **I'm on site**. Tap on arrival.
3. **Finish visit**. Tap when you are done.

A finished card shows **Done ✓**.

## Follow the Now card

The **Now** card on the job shows the one next thing to do. Tap its button. A strip below shows what is done and what is left.

The order is:

1. **On my way**, then **I'm on site**.
2. The safety form, if the job needs one.
3. The checklist.
4. Photos and forms the next step needs.
5. The workflow step, such as **Start install** or **Submit for QA**.
6. **Finish visit**.

The hint under the button says what it is for. A step that needs input opens a dialog for it.

## Use the checklist

1. Under **Checklist**, tick each item as you finish it.
2. The header shows how many are done.

Items for other departments are greyed out. You can't tick them. A tick with no signal shows **Saved · waiting for signal**.

## Take photos and add documents

Under **Photos & documents**:

- **Take photo** opens the camera.
- **Add as-built** and **Add document** pick a file.

Photos are shrunk before upload. With no signal they wait on the phone. Select a photo to view it. **Delete photo** removes it. **Remove from phone…** removes one that never uploaded. A file you uploaded can be removed with **Delete file…**.

**Still missing** lists photos and forms that the next step needs. Each has a button, such as **Take photo**.

## Fill in forms

1. Under **Forms**, select **Fill “form name”**.
2. Fill in the fields and select **Submit form**.

Your answers are saved as you type. If you close the form, **Keep this draft?** asks:

- **Keep editing**
- **Discard draft**
- **Keep draft**

A kept draft shows on the button as **Continue “form name” (draft)**. Drafts last 30 days.

Select a submitted form to read it. If it allows, **Submit correction** adds a new version. The first one stays on record.

## Move a job on

Under **Workflow steps**, select a step button. A blocked step shows **Not yet:** and the reasons.

## Report a problem

1. On the job, select **Report a problem…**.
2. Under **What's stopping you?**, pick one: Customer not home / not available, Can't get access, Missing material, Unsafe to work, Weather, Needs engineering / different plan, or Something else.
3. Enter **Details for dispatch**.
4. Select **Put on hold**.

Dispatch sees it right away. You can lift a hold you added with **Clear hold**. Holds added by the office or a workflow need the office to clear them.

## Leave notes

Under **Notes**, write in **Add a note** and select **Post note**. Notes are shared with the office and other crews. You can **Edit note** for 15 minutes.

## Record time and materials

1. Under **Time & materials**, select **Add entry**.
2. Pick the **Code**. The **Unit** fills in.
3. Enter **Quantity** and **Work date**. Optional: **Crew**, **Worker** and **Notes**.
4. Select **Save changes**.

Statuses are submitted, approved and rejected. A rejected entry shows the reviewer's note. Select **Fix entry…** to correct it and send it back. **Edit entry…** and **Delete entry…** work until approved.

The **T&M** tab lists all your entries. Its filter has **Needs attention or waiting**, **Rejected (fix these)**, **Approved (will be paid)** and **Everything**. A red count marks rejected entries.

## See the day on a map

On **Today**, open **Map of today's stops**. Stops are numbered. A dashed line joins them in order. A green dot shows where you are. Select a stop, then **Open job**.

**Navigate to next stop** opens directions to the next unfinished stop.

The map needs signal the first time. Stops with no location are left off, and a note says so.

## Read alerts

The bell shows unread alerts. Open it to read them. Select an alert to open its job. **Mark all alerts read** clears the count.

An **URGENT** banner stays on screen until you open or dismiss it.

## Work offline

The app keeps the last jobs, steps and forms on the phone. With no signal:

- Booking buttons, steps, form submissions, checklist ticks, notes, holds and T&M entries are saved and sent later.
- Photos and documents wait on the phone.
- The top bar shows **No signal · n waiting**. With signal back it shows **n waiting to send**. Tap it to send now.
- Items waiting show **Waiting for signal** on the job.

The server's rules still apply when changes are sent. If one is refused, a red box says **n changes were not accepted** and why. Select the job, fix it, then **Dismiss all…** or ✕. For a photo, select **Retry upload**, or discard it.

Today's and tomorrow's jobs are loaded in advance. Cached data is kept for 7 days.

Open the app once with signal after any update. Stay signed in with **Keep me signed in on this device**. The sign-in lasts 30 days by default, but each access token lasts 1 hour. After that, reach signal once before queued changes can send.

## Install on the home screen

The app has an icon and a manifest. It has no install button of its own. Use the browser:

- Android Chrome: open the menu and select **Install app** or **Add to Home screen**.
- iPhone Safari: select Share, then **Add to Home Screen**.

It then opens full screen as **Field app**.
