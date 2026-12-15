# Fieldline token and pattern reference

What exists today, where it lives, and what to use for what. These were read from the code on 2026-12-15. If this file and the CSS disagree, the CSS is right; update this file.

- Tokens: `frontend/src/shared/styles/tokens.css` (`:root` for light, `:root[data-theme="dark"]` for dark). It holds custom properties only; `base.css` imports it, and the API docs page imports it on its own. Add new tokens there, always with a light and a dark value.
- Element defaults, the app shell, dialogs, drawer, toasts and the reduced-motion rule: `frontend/src/shared/styles/base.css`.
- Shared layout pieces: `frontend/src/shared/styles/shared.css`.
- Notes and evidence: `shared/styles/comments.css`, `shared/styles/evidence.css`.
- Theme switch: `shared/theme.ts` (Vue toggle), `shared/theme-init.js` (inlined before first paint). Both use the localStorage key `fieldline.theme` (`auto` | `light` | `dark`) and set `data-theme` on `<html>`.
- Page CSS: `frontend/src/pages/<page>/<page>.css`. A page adds only what is its own.

## Contents

1. Color tokens and their roles
2. Measured contrast
3. Layout, size and shape tokens
4. Type sizes in use
5. Spacing values in use
6. Breakpoints in use
7. Shared classes and components
8. Known gaps

## 1. Color tokens and their roles

The mapping to Material 3 color roles is given so research guidance can be applied. It is not a request to rename anything.

| Token | Role | M3 equivalent | Use for |
|---|---|---|---|
| `--bg` | Page background | surface (or surface-dim) | `body`, the area behind cards |
| `--panel` | Default container | surface-container | Cards, top bar, drawer, dialogs, side panels |
| `--panel-raised` | Container that sits above a panel | surface-container-high | Inputs, list items inside a card, the Now card |
| `--panel-glass` | Translucent panel over a map | none | Map legends and overlays |
| `--subtle` | Quiet fill | surface-container-highest | Hover fill, neutral chips, table header fill, empty grid cells |
| `--ink` | Main text | on-surface | Body text, headings |
| `--ink-2` | Secondary text that must stay readable | on-surface-variant | Supporting text, chip text |
| `--muted` | Labels and meta | on-surface-variant (lighter) | Field labels, timestamps, counts |
| `--muted-2` | Decoration only | outline | Icons, dividers, map pins, diagram edges, the card hover border. **Never text** (2.8:1 in light). Faint text uses `--muted`; there is no `.muted-2` class |
| `--line` | Borders and dividers | outline-variant | Card borders, table rules, button outlines |
| `--field-line` | Form field boundary | outline | Borders of `input`, `select`, `textarea` (base.css). At least 3:1 on `--panel` and `--panel-raised` in both themes (WCAG 1.4.11). Use it for any custom field or checkbox border |
| `--accent` / `--accent-hover` | The one action colour | primary | The primary button, links, focus ring, selected tab |
| `--accent-soft` | Quiet accent fill | secondary-container | Highlighted or keyboard-active row (address suggestions). Text on it stays `--ink`. Same value as `--info-bg` |
| `--accent-ink` / `--on-accent` | Text on accent or emergency fills | on-primary | Text on `button.primary`, on `--emergency` |
| `--emergency` `--high` `--normal` `--low` | Job priority | none (domain colours) | The 4px left stripe on cards, map dots. Always paired with a text label. `--emergency` also fills `button.primary.danger` and error toasts, and passes 4.5:1 as text on `--bg` and the panels; still prefer `--danger-ink` for red text |
| `--hold` | On hold | none | Hold chips (`.chip.hold`, on `--info-bg`) |
| `--ok` | Done / next stop | none | Map pins, checkbox `accent-color` |
| `--danger-*` `--warn-*` `--ok-*` `--info-*` | Status triples: `-ink` text, `-bg` fill, `-line` border | error / error-container, and the same pattern for the others | Alerts, banners, status chips, inline validation |
| `--shadow-rgb`, `--shadow`, `--shadow-2`, `--shadow-3` | Shadow colour and three elevations | elevation levels 1, 3, 5 | `--shadow` rests under cards that float (board cards, the Now card); `--shadow-2` for a drawer or popover (`.drawer`, `.alerts-panel`, MoreMenu); `--shadow-3` for a dialog |
| `--map-filter` | Inverts map tiles in dark | none | `.leaflet-tile-pane` only |

Rules that follow from the roles:

- One accent. Use `--accent` for the single most important action on a view, links and selection. Do not use it as decoration.
- Status colours always come as a triple. Text on a `-bg` uses the matching `-ink` (for example `--warn-ink` on `--warn-bg`).
- Priority and status are never colour alone: there is always a word (chip text, a label, an icon with an accessible name).
- No hex values in page CSS, including `pages/docs/docs.css`: it imports `tokens.css`, and `docs/main.ts` toggles Swagger UI's own `html.dark-mode` theme from `data-theme`, so the API browser follows the theme switch.

## 2. Measured contrast

Computed with the WCAG relative-luminance formula from the token values. AA needs 4.5:1 for normal text, 3:1 for large text (at least 24px, or 18.66px bold), and 3:1 for UI component boundaries and meaningful graphics (WCAG 1.4.11).

| Pair | Light | Dark | Verdict |
|---|---|---|---|
| `--ink` on `--panel` | 14.5 | 14.1 | Pass |
| `--ink-2` on `--panel` | 9.1 | 10.6 | Pass |
| `--muted` on `--panel` | 5.4 | 6.4 | Pass |
| `--muted` on `--bg` | 4.87 | 6.9 | Pass |
| `--muted` on `--subtle` | 5.1 | 5.7 | Pass |
| `--muted-2` on `--panel` | **2.8** | 3.97 | **Not for text.** Decoration only (and below 3:1 as a graphic in light, so never the only cue) |
| `--accent` on `--panel` (links) | 5.1 | 5.4 | Pass |
| `--accent-ink` on `--accent` | 5.6 | 5.9 | Pass |
| `--emergency` on `--panel` (as text) | 5.1 | 6.2 | Pass (4.65 on `--bg`) |
| `--on-accent` on `--emergency` | 5.6 | 6.7 | Pass |
| `--danger-ink` on `--danger-bg` | 5.6 | 7.7 | Pass |
| `--warn-ink` on `--warn-bg` | 5.7 | 8.4 | Pass |
| `--ok-ink` on `--ok-bg` | 5.8 | 9.1 | Pass |
| `--info-ink` on `--info-bg` | 7.1 | 8.4 | Pass |
| `--hold` on `--info-bg` (`.chip.hold`) | 4.73 | 5.7 | Pass |
| `--field-line` on `--panel` / `--panel-raised` | 3.5 / 3.65 | 3.49 / 3.27 | Pass 1.4.11 for field boundaries |
| `--line` on `--panel` | 1.3 | 1.36 | Dividers and card edges only; never a field boundary (use `--field-line`) |
| `--high` on `--panel` | **2.75** | 9.3 | Fails 3:1 as a graphic in light. Fine as a stripe next to a text label, never alone |
| `--ok` on `--panel` | 3.1 | 8.7 | Graphic only |

To re-check after changing a token, run `node .claude/skills/frontend-ui-ux/scripts/contrast.mjs` from the repo root (add pairs as `fg:bg`, for example `muted:subtle`).

## 3. Layout, size and shape tokens

| Token | Value | Use |
|---|---|---|
| `--space-1` … `--space-7` | 4, 8, 12, 16, 24, 32, 48px | The spacing scale (M3's 4dp step). Gaps, padding and margins use only these |
| `--stack` | `var(--space-3)` (12px) | Gap between form fields, between cards in a column |
| `--page-pad` | `var(--space-4)` (16px; `--space-3` under 600px) | Page gutter, gap between big regions |
| `--page-max` | 1320px | Width of a document page (`.page`, admin) |
| `--card-pad` | 12px 14px | Padding of every boxed block |
| `--dialog-sm` / `-md` / `-lg` | 440 / 560 / 880px | `dialog.sm` (a question), default (a form), `dialog.wide` (a table or a long form) |
| `--tap` / `--tap-min` | 48px / 44px | Field-app buttons (`.big`, upload and quick-action buttons) / the floor for anything tappable on a phone |
| `--radius` | 8px | Cards, tables, fieldsets |
| `--radius-sm` | 6px | Buttons, inputs, `.button-link`, small boxed notes. Pills use 999px; dialogs, the login card and field-app cards 12px |
| `--shadow` / `--shadow-2` / `--shadow-3` | 1-3px soft / `0 8px 24px` .16 / `0 20px 40px` .25 | Resting card / drawer and popover / dialog |
| `--motion-short` | 150ms | Duration of any transition (M3 short3). The global reduced-motion rule in base.css switches all motion off |
| `--mono` | `ui-monospace, SFMono-Regular, Menlo, Consolas, monospace` | Code, JSON editors, sign-in codes |

## 4. Type sizes in use

Base: `font: var(--text-md)/1.4 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif` on `:root`. Headings: h1 `--text-xl`, h2 `--text-lg`, h3 `--text-md`, all weight 600.

| Token | Size | Use (M3 role) |
|---|---|---|
| `--text-xs` | 11px | Chips, pills, badges, diagram labels (label-small). The floor: nothing smaller on screen |
| `--text-sm` | 12px | Labels, meta, table headers, `.small`, code (label-medium / body-small) |
| `--text-md` | 14px | Body, tables, links, empty states (body-medium) |
| `--text-lg` | 16px | Section titles, phone inputs (stops iOS zoom), big buttons (title-medium / body-large) |
| `--text-xl` | 18px | Page title, the brand |
| `--text-2xl` | 22px | Job title, the field app's day heading, sign-in card title (title-large) |
| `--text-3xl` | 28px | Rare display numbers, the sign-in code (headline-medium) |

New CSS writes `font-size: var(--text-*)`. The off-scale sizes (9-10.5, 12.5, 13, 15, 17, 20, 24px) were folded into the scale: 13px body and link text became 14px, 13px meta 12px, 15px 16px. What is left outside it: the printed work order in `jobs.css` (`@media print`, sized for paper, deliberately), and `pages/signin/signin.css` (`.code-input` 20px and a literal mono stack; that file was out of scope for the token pass). On-scale literals (`12px`, `14px` …) still appear in older rules; switch them to the token when you touch them.

## 5. Spacing values in use

`gap` values counted: 8px (57), 6px (53), 4px (27), 12px (18), 10px (17), 2px (16), 16px (6), and a long tail (14, 18, 20, 22, 40px). Paddings follow the same pattern. Most values sit on a 2px or 4px step, not a consistent 4px or 8px grid. The scale now exists (`--space-1` … `--space-7`, section 3); 6px and 10px literals are legacy and round to 8px, or 4px/12px, when you touch them.

## 6. Breakpoints in use

`max-width` 600, 700, 760, 900, 980 and 1000px, plus `pointer: coarse` (notes only) and `print`. The meaningful ones:

- **900px**: the field app (`portal.css`) and the board switch to one column, and touch sizes (44-48px) turn on.
- **760px**: the top bar wraps onto three lines; the work orders table becomes cards.
- **600px**: `--page-pad` drops to 12px. This matches M3's compact/medium boundary (600dp).

`base.css` ends with a global `@media (prefers-reduced-motion: reduce)` rule that cuts every animation and transition to ~0 and turns off smooth scrolling. Script-driven smooth scrolling (`scrollIntoView({ behavior: 'smooth' })`) is not covered by CSS: check `matchMedia('(prefers-reduced-motion: reduce)')` first, as `admin/workflows/OverviewTab.vue` does.

## 7. Shared classes and components

Reach for these before writing anything new.

**Components** (`frontend/src/shared/components/`):

| Component | What it is | Notes |
|---|---|---|
| `AppShell.vue` | Signed-in frame: sign-in card until `/me` answers, then TopBar and the page | Mounts ToastHost, ConfirmHost, FieldsHost |
| `TopBar.vue` | Brand, page title, page links, who is signed in, theme switch, sign out | `#actions` slot for page buttons. Field roles get no page links |
| `AppDialog.vue` | Native `<dialog>` modal with a title | `guard` prop asks before Escape closes a dirty form. Add `class="sm"` or `class="wide"` |
| `ConfirmHost.vue` + `confirmDialog()` (`shared/dialogs.ts`) | Promise yes/no question | `danger: true` makes the main button red. Use a verb label: `okLabel: 'Delete note'` |
| `FieldsHost.vue` + `askFields()` | Promise form of typed fields | Supports drafts and the dirty-close guard |
| `FieldControl.vue`, `ScalarControl.vue` | One typed field | Use for any form built from a field spec |
| `TabBar.vue` | `role="tablist"` tabs with optional counts | Config pages, job page, board drawer. v-model is the selected key. WAI-ARIA keyboard: roving tabindex, Left/Right (wrapping), Home/End; moving selects |
| `ToastHost.vue` + `toast()` (`shared/toast.ts`) | Bottom-centre snackbar, `aria-live="polite"` | `''` 3.5s, `'warn'` and `'err'` 7s. No action button today |
| `ProblemAlert.vue` | One readable line for an API error, `role="alert"` | Uses `describeError` from `shared/problem.ts` |
| `NotesThread.vue` | Job notes | Has its own coarse-pointer sizes in comments.css |
| `PhotoGrid.vue`, `PhotoTile.vue`, `PhotoViewer.vue`, `SubmissionView.vue` | Evidence | evidence.css |
| `ThemeToggle.vue`, `BrandLink.vue`, `LoginCard.vue` | Small pieces | |

**Classes** (base.css, shared.css):

- Buttons: `button` (outlined, low emphasis), `button.primary` (filled, one per view), `button.danger` (red text), `button.primary.danger` (a destructive confirm), `button.small`, `.button-link` (a link that looks like a button). The field app adds `.btn`, `.big` (48px).
- Layout: `.page`, `.page-head`, `.block-head`, `.toolbar`, `.spacer`, `.form-row`, `.btn-row`, `menu` (right-aligned buttons, Cancel left of the main one).
- Containers: `.card-block`, `.card-section`, `.sub-card` (one recipe), `.table-wrap` + `table.grid`, `.kv` (term and value), `ul.plain`.
- Status: `.chip` (+ status classes), `.pill` (`.ok`, `.off`), `.count`, `.error`, `.muted`, `.empty`, `.loading`.
- Field app: `.now-card`, `.field-card`, `.checklist`/`.check-item`, `.missing`, `.blocker`, `.ready`, `.sync-pill`, `.urgent-banner`.
- Overlays: `.drawer` (right side sheet, 440px), `.alerts-panel` (popover), `.ev-viewer` (full screen).
- Helpers: `.visually-hidden` (shared.css) hides content visually but keeps it for screen readers, and hides file inputs behind their styled label.

## 8. Known gaps

The 2026-12-15 token pass added the spacing and type scales, `--field-line`, `--accent-soft`, `--mono`, `--tap`, `--radius-sm`, `--shadow-2`/`-3`, `--motion-short`, the reduced-motion rule, dark mode for the API docs and TabBar keyboard support, and fixed the `--muted`, `--emergency` and `--hold` contrast near-misses. What remains:

1. **Graphics below 3:1 in light:** `--high` (2.75) and `--muted-2` (2.8) on `--panel`. Both always sit next to text today; don't let either carry meaning alone.
2. **Legacy literals:** on-scale `font-size` px values, 6px/10px gaps and a few 9-10px radii remain in older rules. Tokenise them when you touch the rule; don't do drive-by sweeps.
