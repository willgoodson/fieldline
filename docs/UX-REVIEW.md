# UI/UX review — 2026-12-10

Scope: the four web clients (`/board`, `/portal`, `/admin`, `/ops`) and `web/shared`. Visual styling is out of scope; this is about getting work done.

## Bugs (fix first)

| # | Page | Problem | Effect |
|---|---|---|---|
| B1 | Board | "Do it" sends transitions with no input. Transitions that ask for input (Cancel needs a reason, Reschedule needs a date) always fail. | Dispatchers can't cancel or reschedule from the board. The portal already asks for input; the board doesn't. |
| B2 | Ops | Error toasts use kind `'error'`, but the CSS only styles `'err'`. | Failures on /ops look like ordinary success toasts. |
| B3 | Board | Status text uses `replace('_', ' ')`, which only replaces the first underscore. | Minor: some labels show stray underscores. |

## Cross-cutting

- **No deep links.** No page puts the open job in the URL. A refresh loses your place, and you can't paste a job to a colleague. Each page should read and write `#job=<id>` (the board: `?job=`), and other pages should link to it. For example, `/ops` at-risk rows should open the job on the board.
- **Jobs can be found only by number or title.** Searching by address or external ref (for example a BSS order number) is what people actually have.
- **No sense of time pressure on job lists.** Cards and list rows don't show SLA due or overdue, though the API provides `stage.slaDueAt`.

## Dispatch board

1. Ask for required input when running a transition (B1). Reuse the same prompt pattern as the portal.
2. Drawer is read-only for holds and tasks. Add: add a hold (type and reason), clear a hold, and mark a task done or in progress.
3. SLA badge on cards ("2 h left" / "overdue"), and an option to sort the queue by urgency (overdue first, then priority, then due time). Today the queue is in creation order.
4. Booking needs drag and drop. Add a "Book…" button in the drawer that opens the existing booking dialog with crew and day pickers, so it works by keyboard and on touch screens.
5. Deep link: `?job=<id>` opens the drawer; closing it clears the link.
6. Queue silently stops at 200 jobs. Show "showing 200 of more" when it hits the limit.

## Contractor portal

1. Deep link `#job=<id>` and keep the selected job across refresh.
2. On narrow screens the list and the detail stack up, with no way back to the list. Add a "← Jobs" control at the top of the detail when narrow, and scroll the detail into view when a job opens.
3. No refresh. Add a Refresh button and quiet polling every 60 s while the tab is visible, keeping the open job.
4. Ask for confirmation before marking a booking "completed", since crews can't undo it.
5. Clicking an entry in Time & materials should open the job *and* scroll to the entry, highlighting it, with its Fix dialog ready for rejected entries.
6. The job list could filter by stage (Not started / In progress / Waiting on review) as well as by text.

## Workflow admin

1. Warn about unsaved draft edits when leaving the page or switching workflow or version (`beforeunload` plus an in-page confirm).
2. Ctrl/Cmd+S saves the draft.
3. Validation errors list JSON paths. Clicking one should select the matching key in the textarea, and JSON syntax errors should show line and column.
4. Job types in the sidebar should be clickable and open their workflow.
5. Add a "Copy JSON" button and a "Diff against published" summary (stages and transitions added, removed or changed) before publishing.

## Operations

1. Fix the error toasts (B2).
2. At-risk rows should link to the job on the board (`/board/?job=<id>`).
3. Auto-refresh the SLA tab every 60 s while visible, with a "Updated 12:04" stamp.
4. Integrations: a "Copy inbound URL" button (full URL), a "Load more" for the message log (the API pages with `before`), and a "Replay all failed" button with a confirm step.
5. Outbound: list each dead delivery (event type, error, attempts) inline, not just the last failure.

## Work split

Each page is independent, so one agent per page, and they don't touch each other's files:

- **Board** (Sonnet): B1, B3, board items 2–6. Owns `web/board/*`.
- **Portal** (Sonnet): portal items 1–6. Owns `web/portal/*`.
- **Admin** (Sonnet): admin items 1–5. Owns `web/admin/*`.
- **Ops** (Haiku): B2 and ops items 2–5. Owns `web/ops/*`.

Nobody edits `web/shared/*` or server code. Agents must keep the existing look and use only the public API.
