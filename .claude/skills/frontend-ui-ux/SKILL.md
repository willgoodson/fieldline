---
name: frontend-ui-ux
description: Fieldline's UI/UX rules for calm, uncluttered, functional screens, built on Airbnb's DLS, Material Design 3, web.dev, Nielsen and WCAG 2.2 AA and tied to this repo's theme tokens and shared Vue components. Use it for any change to the frontend in this repo, before writing code: pages or components in frontend/ or frontend/src (board, workorders, portal/field app, people/setup, admin, ops, signin, welcome), CSS or theme tokens, layout, dialogs, drawers, tabs, forms, empty/loading/error states, mobile or touch behaviour, or UX copy such as button labels, errors and toasts. Also use it to review or screenshot a front-end change. Use it even when the request only says "add a button", "show X on the job page" or "tidy this screen".
---

# Fieldline front-end UI/UX

Fieldline has three kinds of users, and every screen is for one of them first:

- **Dispatchers** on desktops (board, work orders). They scan dense lists for hours. Optimise for scanning and few clicks.
- **Fiber techs** on phones (portal / field app). They wear gloves, work in sunlight, and have bad signal. Optimise for one big obvious next step, high contrast and offline safety.
- **Admins** configuring workflows, forms, people and integrations (admin, people, ops). They do rare, high-stakes work. Optimise for clarity, safe defaults and recoverable mistakes.

Before designing, name the user and the one job of the view. If you can't, the view is doing too much.

Deeper material:
- `references/tokens.md`: every token, the shared classes and components, measured contrast, and the remaining gaps. Read it before you write CSS.
- `references/research.md`: the Airbnb, Material 3, web.dev, NN/G and WCAG findings behind these rules, with sources. Read it when a rule here doesn't settle a case.

## Core principles

1. **Unified** (Airbnb): extend `frontend/src/shared` and the tokens in `shared/styles/tokens.css`; do not make page-local look-alikes. A fix in a shared component reaches every page.
2. **One job per view, one primary action** (M3 buttons): at most one `button.primary` visible per view or dialog. Other actions are plain `button`, small, or tucked away.
3. **Minimalist** (Nielsen #8): every extra element competes with the ones that matter. Remove before you add. Spacing and headings group content better than boxes, borders and colour.
4. **Recognition over recall** (Nielsen #6): show the current state, such as the stage, holds, what is missing and the next step, so nobody has to remember it.
5. **Status is visible and calm** (Nielsen #1): say what happened in words, near where it happened. Use colour only to support the words.
6. **Text over glyphs** (Airbnb): a short label beats an icon whose meaning has to be guessed. Any icon-only control needs an `aria-label`.
7. **Safe and reversible** (Nielsen #3, #5): prevent errors with good defaults and constraints, confirm only destructive steps, and prefer undo to nagging.

## Decluttering and progressive disclosure

- **Show the default, hide the rare.** Put on screen what most users need most of the time, and move the rest one step away behind a visible, labelled control, such as "More filters", "Advanced", or `<details><summary>Show history</summary>`. If something is hidden, the way to it must be obvious (NN/G).
- **Two levels at most.** If a design needs a third level of disclosure, simplify the design instead.
- **Staged disclosure.** Show dependent fields only once the choice that controls them is made (for example, the custom fields in New job appear once a job type is picked).
- **Not everything on one screen.** Split by task, not by data model. The job drawer shows what a dispatcher acts on; the full record lives on the job page.
- **No duplicate paths.** The same action shouldn't appear twice on one view.
- **Empty sections disappear** rather than showing headings with nothing under them. Use one empty state for the whole view, not one per section.
- **Avoid decoration**: no extra borders around bordered things, no cards inside cards inside cards, no explanatory text that repeats the label.
- Cut filler copy. Microcopy is a verb plus an object ("Book crew", "Save changes", "Delete note"), never "OK" or "Submit".

## Layout, spacing, type and colour (use the tokens)

**Layout.** Document pages use `.page` (max `--page-max`, gutter `--page-pad`) with `.page-head` for the title and its actions, and `.toolbar` for search and filters. Full-window tools (board, field app, workflow editor) fill the window instead. M3 breakpoints: compact <600, medium 600–839, expanded ≥840. The repo's working breakpoints are 600 (gutter), 760 (top bar wraps; tables become cards) and 900 (field app and board go to one column; touch sizes turn on). Reuse these; do not add new ones. Use one pane below 900px and at most two panes above it.

**Spacing.** Lay out with `gap` on the parent, not margins on the children. Use `--stack` (12px) between fields and stacked cards, `--card-pad` inside boxes, and `--page-pad` between regions. Everything else comes from the scale `--space-1` … `--space-7` (4, 8, 12, 16, 24, 32, 48px; M3's 4dp step). Reach for a 6px or 10px literal only to match a neighbour you aren't changing.

**Type.** Base `--text-md` (14px)/1.4 system-ui. Headings: h1 `--text-xl`, h2 `--text-lg`, h3 `--text-md`, weight 600. Use only the scale: `--text-xs` 11px (chips, badges), `--text-sm` 12px (labels, meta), `--text-md` 14px (body, tables, links), `--text-lg` 16px (section titles, phone inputs and buttons), `--text-xl` 18px (page title), `--text-2xl` 22px (job title), `--text-3xl` 28px (rare display numbers). Never go below 11px, and on a phone keep body text at 14px or more and inputs at 16px (below 16px, iOS zooms in). Monospace is `--mono`. Use `font-variant-numeric: tabular-nums` for numbers in columns.

**Colour.** Use tokens only; no hex values in page CSS. Use them by role:
- Surfaces step up from `--bg` to `--panel` to `--panel-raised`, with `--subtle` for hover and quiet fills and `--accent-soft` for a highlighted row. Show elevation with these tones first and add a shadow only to things that float (M3: shadows only when needed): `--shadow` for a raised card, `--shadow-2` for a drawer or popover, `--shadow-3` for a dialog.
- Shape: `--radius` (8px) for cards and tables, `--radius-sm` (6px) for buttons and inputs.
- Text: `--ink`, then `--ink-2`, then `--muted`. **`--muted-2` is decoration only** (icons, dividers, pins; 2.8:1 in light), never text.
- Borders: `--line` for cards and dividers; `--field-line` for inputs, selects, textareas and any custom checkbox (3:1, WCAG 1.4.11).
- `--accent` is for the one primary action, links, selection and focus. It is not decoration.
- Status comes as triples: `--danger-ink` on `--danger-bg` with `--danger-line`, and the same for `warn`, `ok` and `info`. For red text use `--danger-ink`; `--emergency` is a fill and stripe colour.
- Priority (`--emergency`, `--high`, `--normal`, `--low`) is the 4px left stripe plus a text label, never colour alone.
- Every change must look right in **both themes**. Dark mode is set with `:root[data-theme="dark"]`. Never style with `prefers-color-scheme` directly, because the user can override it.

If a token you need doesn't exist, use the nearest existing one and note the gap in your summary. Don't create a page-local `--var`. A real gap belongs in `tokens.css` with both a light and a dark value.

## Which container to use

| Need | Use | Fieldline piece |
|---|---|---|
| Quick question before a destructive or irreversible step | Small dialog | `confirmDialog({ title, okLabel: 'Delete note', danger: true })` |
| Short form (≤ ~8 fields) that creates or edits one thing | Dialog | `AppDialog` (medium width; `class="wide"` for a table or long form) or `askFields()` |
| See or act on one item while keeping the list or board visible | Side sheet (drawer) | `.drawer` (440px right; full width on phone) as in `board/JobDrawer.vue` |
| A full record or a long multi-step task | Its own page or route | e.g. `/workorders/` job page; on a phone the drawer/dialog becomes full screen |
| Peer sections of one object at the same level (≤ 4–5) | Tabs | `TabBar.vue`. Not for sequential steps; a stepper or one form with sections is better for those |
| Secondary detail that most people skip | Inline expand | `<details><summary>`: history, advanced fields, the map on the field app |
| Short confirmation that needs no action | Toast | `toast('Saved')`. Never the only place for an error or for something the user must act on |
| Error or blocker the user has to act on | Inline alert next to the cause | `ProblemAlert`, `.blocker`, `.missing`, `.error`, `.urgent-banner` |

Rules: don't stack modals (no dialog on top of a dialog; a confirm from `confirmDialog` is the only exception). A dialog has a clear title, Cancel on the left of the main button (`menu`), Escape closes it, and a dirty form asks before it closes (the `guard` prop). Don't use a dialog for low-priority information (M3).

## States: empty, loading, error, success

Every view that loads data has all four states. Design them, don't leave them to chance.

- **Empty**: `.empty`, one muted sentence that says what this is and what to do next, with at most one action: "No jobs match these filters. Clear filters". Tell apart "nothing yet" from "nothing matches".
- **Loading**: show nothing for the first ~200ms, then `.loading` text or a skeleton the same size as the content, so the layout doesn't jump (CLS ≤ 0.1). For anything over ~5s, show real progress (photo uploads). Keep stale data visible while refreshing, and say how old it is (`#updated.stale` on the field app).
- **Error**: put the message next to its cause, in plain words, with a way out: retry, fix the field or dismiss. API errors go through `ProblemAlert` / `describeError`, which explains a guarded step ("Needs 2 photos"). Don't show stack traces or raw codes. Don't clear the user's input when an error happens.
- **Success**: a brief `toast()` for confirmation, plus the UI changing (the chip updates, the row moves). Offer Undo where it's cheap instead of confirming first.
- **Offline (field app)**: actions queue and say so (`.sync-pill`, "waiting for signal"), and refused changes stay listed with the reason until they are dismissed. Never pretend a queued write succeeded on the server.
- Announce changes without moving focus: `role="status"` / `aria-live="polite"` for updates (ToastHost already does this) and `role="alert"` for errors.

## Forms

- The label goes above the field and is always visible (the shared `label` is a grid). A placeholder is an example, not a label.
- Ask only for what's needed now. Use smart defaults (today, the current crew, the last used value) and put rare fields behind "More options".
- Group fields with `fieldset`/`legend`, and lay them side by side with `.form-row` (they stack on narrow screens). Use a single column on a phone.
- Mark required fields with `*` (`.req`) and say once what it means, or mark the optional ones "(optional)" when most fields are required.
- Use the right input: `type="email"`/`tel`, and `inputmode="numeric"`/`decimal` with `type="text"` for codes and quantities (not `type="number"`), plus `autocomplete` values. Use selects or radios for short known lists, and segmented `.mode-toggle` for 2–3 options.
- Validate inline after the field is left and again on submit. The error text goes under the field, replaces any hint (so the layout doesn't shift), and says how to fix it. Focus moves to the first invalid field. Don't disable the submit button to signal invalidity.
- The submit label names the result ("Create job", "Send for review"). While saving, set the button busy (`.btn.busy` or `disabled`) to prevent double submits, and keep the form's values if saving fails.
- Don't make anyone type the same thing twice in one flow (WCAG 3.3.7). Keep drafts for long field forms (`askFields` `draft` option).
- Sign-in: allow paste and password managers (`autocomplete="username"`/`current-password`), and use no puzzles (WCAG 3.3.8).

## Mobile and field rules (portal, and any phone view)

- **Touch targets of `--tap` (48px)** on the field app (`.big`, `.card-actions .btn`); `--tap-min` (44px) is the floor for anything tappable, with at least 8px between targets. WCAG 2.5.8's 24px minimum is a legal floor, not a goal.
- **One big next action.** The Now card pattern: the primary step is full width, at least 56px, and in the thumb zone. Secondary actions are smaller and further from it, and destructive actions are never next to the primary.
- **Sunlight:** body text in `--ink`/`--ink-2`, never `--muted-2`. Aim for 7:1 on key text. Don't rely on subtle tints to show state; add a word, a border or a check.
- **Gloves:** no small or precise targets, no hover-only controls, no long-press-only or swipe-only actions, and no drag-only actions (WCAG 2.5.7; the board's drag-to-book also has a Book button). Checkboxes are at least 28px inside a 52px or taller row (`.check-item`).
- **Bad signal:** optimistic, queued writes with visible sync status. Keep reads cached. Avoid spinners that block the screen. Keep payloads and JS small, because interactions must respond within 200ms (INP).
- **One column below 900px.** List or detail is one at a time, with a Back button (44px). Nothing scrolls sideways except tables in `.table-wrap` (WCAG 1.4.10, 320px).
- Inputs are 16px or larger. Sticky bars must not cover the focused field (WCAG 2.4.11).
- Tech-facing copy is short and concrete: "Take 2 photos of the splice tray", not "Evidence requirements unmet".

## Accessibility minimums (WCAG 2.2 AA)

- Contrast: text 4.5:1 (large text 3:1). Control boundaries, focus rings and meaningful icons 3:1. Check both themes with `scripts/contrast.mjs`.
- Use semantic elements: `button` for actions and `a` for navigation. `TabBar` already gives the `role="tab"`/`aria-selected` wiring and arrow/Home/End keys with a roving tabindex; hand-rolled tabs must do the same. Every dialog has a title (`AppDialog` adds `aria-labelledby`). Headings follow the order h1 (TopBar), h2, h3.
- Every control has a visible label or an `aria-label`. Group fields with `fieldset`/`legend`. Tie errors to their field with `aria-describedby`.
- Focus is always visible (base.css gives the 2px `--accent` outline; never remove it without a replacement). The keyboard order follows the visual order. Dialogs trap focus and return it (native `<dialog>` does this).
- Don't use colour alone for status, priority or errors.
- Text resize to 200% and reflow at 320px work without loss.
- Motion: keep it short (`--motion-short`, 150ms) and functional. base.css already switches off all CSS transitions, animations and smooth scrolling under `prefers-reduced-motion: reduce`; script smooth scrolling must check `matchMedia('(prefers-reduced-motion: reduce)')` itself.

## Pre-merge review checklist

- [ ] I can name the user (dispatcher, tech or admin) and the one job of each changed view.
- [ ] There is at most one `button.primary` per view or dialog, and labels are verb + object.
- [ ] Rare options are behind a labelled disclosure, there are at most two levels, and there are no duplicate actions or empty headings.
- [ ] I used existing components and classes (`shared/components`, base.css, shared.css). I added no new hex values, page-local tokens or breakpoints.
- [ ] Spacing uses `--space-*` (or `--stack`, `--page-pad`, `--card-pad`) and type sizes use `--text-*`.
- [ ] The container (dialog, drawer, tabs, inline expand or page) matches the table above, and no modals are stacked.
- [ ] Empty, loading, error and success states exist and read well. Offline behaviour is honest on field views.
- [ ] Forms: visible labels, correct input types and `inputmode`, inline errors that don't shift the layout, input kept when an error occurs, busy state on submit.
- [ ] Phone: targets are 44–48px, nothing scrolls sideways, inputs are 16px or larger, and the primary action is reachable with a thumb.
- [ ] Light **and** dark were checked; contrast is 4.5:1 for text and 3:1 for UI; status is never colour-only; focus is visible.
- [ ] Copy is short, concrete and consistent with the terms used elsewhere ("job", "hold", "crew", "booking").
- [ ] Screenshots were taken at desktop and phone in both themes and actually looked at (next section).

## Verify visually with Playwright

Chromium and Playwright are preinstalled (`/opt/node-tools/node_modules/playwright`). The bundled script takes 4 screenshots per page (1440×900 desktop and 390×844 phone, each in light and dark). It also reports horizontal overflow, the number of targets under 24px and 44px, and console errors.

1. Start the front end. Ports must stay in 57000–57500. The Vite dev server uses 57030 and proxies the API to 57000. If 57030 is busy (other agents may be running it), use another free port such as `npx vite --port 57031 --strictPort` in `frontend/`, and run it in the background.
2. Signed-out pages (`/signin/`, `/welcome/`, the sign-in card of any page) render without the API. Signed-in pages need the Go server on 57000 with a database (`npm run db:up`, `npm run serve`, a seeded account). Pass `LOGIN=name:password` and the script signs in through the shared sign-in card.
3. Run it from anywhere:
   ```bash
   BASE=http://127.0.0.1:57031 PAGES=/portal/,/board/ OUT=/path/to/scratch LOGIN=tech:secret \
     node /home/user/fieldline/.claude/skills/frontend-ui-ux/scripts/shoot.mjs
   ```
   Set `WAIT='#some-selector'` to wait for content before the screenshot. To check a dialog or a drawer, copy the script into your scratch folder and add the clicks before `page.screenshot`.
4. **Open and look at every image.** Check that there is one obvious primary action, that the hierarchy reads at a glance, that nothing is clipped, overlapping or scrolling sideways on the phone, that dark mode has no white flashes or invisible borders, and that the empty, error and loading states look right.
5. Treat `horizontalOverflow: true` on a phone as a bug. Explain every new target under 44px on a phone view, or fix it. Console errors that come from the missing API are expected without a backend; any others are not.
6. Stop the dev server you started, and keep screenshots out of the repo (put them in your scratch directory).

Also run `npm run fe:typecheck` from the repo root after Vue changes.
