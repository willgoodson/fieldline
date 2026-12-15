# Fieldline token and pattern reference

What exists today, where it lives, and what to use for what. These were read from the code on 2026-12-15. If this file and the CSS disagree, the CSS is right; update this file.

- Tokens: `frontend/src/shared/styles/base.css` (`:root` for light, `:root[data-theme="dark"]` for dark).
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
8. Gaps and the recommended additions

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
| `--muted-2` | Decoration only | outline | Icons, dividers, map pins. Not for text (see section 2) |
| `--line` | Borders and dividers | outline-variant | Card borders, table rules |
| `--accent` / `--accent-hover` | The one action colour | primary | The primary button, links, focus ring, selected tab |
| `--accent-ink` / `--on-accent` | Text on accent or emergency fills | on-primary | Text on `button.primary`, on `--emergency` |
| `--emergency` `--high` `--normal` `--low` | Job priority | none (domain colours) | The 4px left stripe on cards, map dots. Always paired with a text label |
| `--hold` | On hold | none | Hold chips |
| `--ok` | Done / next stop | none | Map pins, checkbox `accent-color` |
| `--danger-*` `--warn-*` `--ok-*` `--info-*` | Status triples: `-ink` text, `-bg` fill, `-line` border | error / error-container, and the same pattern for the others | Alerts, banners, status chips, inline validation |
| `--shadow-rgb`, `--shadow` | Shadow colour and the one resting shadow | elevation level 1 | Cards that float (board cards, the Now card, popovers) |
| `--map-filter` | Inverts map tiles in dark | none | `.leaflet-tile-pane` only |

Rules that follow from the roles:

- One accent. Use `--accent` for the single most important action on a view, links and selection. Do not use it as decoration.
- Status colours always come as a triple. Text on a `-bg` uses the matching `-ink` (for example `--warn-ink` on `--warn-bg`).
- Priority and status are never colour alone: there is always a word (chip text, a label, an icon with an accessible name).
- No hex values in page CSS. `pages/docs/docs.css` has hard-coded hex values for the Swagger UI theme; that is the one known exception and it does not follow dark mode.

## 2. Measured contrast

Computed with the WCAG relative-luminance formula from the token values. AA needs 4.5:1 for normal text, 3:1 for large text (at least 24px, or 18.66px bold), and 3:1 for UI component boundaries and meaningful graphics (WCAG 1.4.11).

| Pair | Light | Dark | Verdict |
|---|---|---|---|
| `--ink` on `--panel` | 14.5 | 14.1 | Pass |
| `--ink-2` on `--panel` | 9.1 | 10.6 | Pass |
| `--muted` on `--panel` | 5.0 | 6.4 | Pass |
| `--muted` on `--bg` | 4.52 | 6.9 | Pass, but only just in light. Do not put muted text on a darker fill than `--bg` |
| `--muted-2` on `--panel` | **2.8** | 3.97 | **Fails for text in both themes.** Decoration only |
| `--accent` on `--panel` (links) | 5.1 | 5.4 | Pass |
| `--accent-ink` on `--accent` | 5.6 | 5.9 | Pass |
| `--emergency` on `--panel` (as text) | **4.47** | 6.2 | Just under AA in light. Use `--danger-ink` for red text |
| `--on-accent` on `--emergency` | 4.8 | 6.7 | Pass |
| `--danger-ink` on `--danger-bg` | 5.6 | 7.7 | Pass |
| `--warn-ink` on `--warn-bg` | 5.7 | 8.4 | Pass |
| `--ok-ink` on `--ok-bg` | 5.8 | 9.1 | Pass |
| `--info-ink` on `--info-bg` | 7.1 | 8.4 | Pass |
| `--hold` on `--info-bg` (`.chip.hold` in base.css) | **4.43** | 5.7 | Just under AA in light at 11px. Prefer `--info-ink` |
| `--high` on `--panel` | **2.75** | 9.3 | Fails 3:1 as a graphic in light. Fine as a stripe next to a text label, never alone |
| `--ok` on `--panel` | 3.1 | 8.7 | Graphic only |
| `--line` on `--panel` (input border) | **1.3** | 1.36 | **Fails 1.4.11 for input boundaries.** Inputs are told apart by the `--panel-raised` fill, which is also below 3:1 |

To re-check after changing a token, run `node .claude/skills/frontend-ui-ux/scripts/contrast.mjs` from the repo root (add pairs as `fg:bg`, for example `muted:subtle`).

## 3. Layout, size and shape tokens

| Token | Value | Use |
|---|---|---|
| `--page-max` | 1320px | Width of a document page (`.page`, admin) |
| `--page-pad` | 16px (12px under 600px) | Page gutter, gap between big regions |
| `--card-pad` | 12px 14px | Padding of every boxed block |
| `--stack` | 12px | Gap between form fields, between cards in a column |
| `--dialog-sm` / `-md` / `-lg` | 440 / 560 / 880px | `dialog.sm` (a question), default (a form), `dialog.wide` (a table or a long form) |
| `--radius` | 8px | Cards, tables, fieldsets. Buttons and inputs use 6px hard-coded; pills use 999px; dialogs and the login card 12px |
| `--shadow` | 1-3px soft | The only resting shadow. Drawer and dialog have their own, larger shadows inline |

## 4. Type sizes in use

Base: `font: 14px/1.4 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif` on `:root`. Headings: h1 18px, h2 16px, h3 14px, all weight 600.

Literal `font-size` values counted across `frontend/src` (CSS and Vue):

| Size | Count | Typical use |
|---|---|---|
| 12px | 67 | Labels, meta, table headers, `.small` |
| 13px | 35 | Dense tables, list subtitles, links in the top bar |
| 11px | 14 | Chips, pills, badges |
| 14px | 12 | Body, h3 |
| 16px | 9 | h2, phone inputs (stops iOS zoom), big buttons |
| 12.5px, 10.5px, 10px, 9.5px, 9px | 15 together | One-offs in admin and the workflow diagram |
| 15, 17, 18, 20, 28px | 16 together | Titles, the brand, the Now button |

There is no type scale token. Fifteen distinct sizes is a sign of drift; see section 8.

## 5. Spacing values in use

`gap` values counted: 8px (57), 6px (53), 4px (27), 12px (18), 10px (17), 2px (16), 16px (6), and a long tail (14, 18, 20, 22, 40px). Paddings follow the same pattern. Most values sit on a 2px or 4px step, not a consistent 4px or 8px grid. There is no spacing scale token besides `--stack` and `--page-pad`.

## 6. Breakpoints in use

`max-width` 600, 700, 760, 900, 980 and 1000px, plus `pointer: coarse` (notes only) and `print`. The meaningful ones:

- **900px**: the field app (`portal.css`) and the board switch to one column, and touch sizes (44-48px) turn on.
- **760px**: the top bar wraps onto three lines; the work orders table becomes cards.
- **600px**: `--page-pad` drops to 12px. This matches M3's compact/medium boundary (600dp).

No `prefers-reduced-motion` rule exists. Only one animation exists (`hl-fade` in portal.css).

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
| `TabBar.vue` | `role="tablist"` tabs with optional counts | Config pages. v-model is the selected key |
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
- Helpers: `.visually-hidden` (shared.css) and `.sr-only` (portal.css) do the same thing.

## 8. Gaps and the recommended additions

These are recommendations for whoever next touches `base.css`. Until they exist, use the nearest existing value and do not invent a page-local token.

1. **Spacing scale.** Add a 4px-based scale, matching M3's 4dp density step and 8dp base. Map the existing tokens onto it so nothing moves:
   ```css
   --space-1: 4px;  --space-2: 8px;  --space-3: 12px; --space-4: 16px;
   --space-5: 24px; --space-6: 32px; --space-7: 48px;
   /* existing: --stack = var(--space-3); --page-pad = var(--space-4) */
   ```
   Then new code uses only these steps. 6px and 10px gaps (70 uses) round to 8px or 4px/12px on contact.
2. **Type scale.** Seven steps covers everything in use. Values are M3's label/body/title sizes in px, trimmed to this app's denser 14px base:
   ```css
   --text-xs: 11px;  /* chips, badges (M3 label-small 11px) */
   --text-sm: 12px;  /* labels, meta, table headers (M3 label-medium / body-small 12px) */
   --text-md: 14px;  /* body (M3 body-medium 14px) */
   --text-lg: 16px;  /* section titles, phone inputs, big buttons (M3 title-medium / body-large 16px) */
   --text-xl: 18px;  /* page title */
   --text-2xl: 22px; /* job title on the field app (M3 title-large 22px) */
   --text-3xl: 28px; /* rare display numbers (M3 headline-medium 28px) */
   ```
   13px (35 uses) is a step between sm and md; keep it only for dense desktop tables, or fold it into 14px. Retire 9 to 10.5px sizes: they are below a comfortable floor, especially outdoors.
3. **Touch target token.** `--tap: 48px` (M3 and web.dev) and `--tap-min: 44px`. The values are repeated as literals in portal.css and comments.css today.
4. **Control radius and field border.** `--radius-sm: 6px` for buttons and inputs (it is a literal in about 23 places). Add `--field-line` with at least 3:1 against `--panel` in both themes (for example a value near `--muted-2` in dark and darker in light), so inputs meet WCAG 1.4.11.
5. **Text-safe faint colour.** Either darken `--muted-2` in light to at least 4.5:1 on `--panel` or document it as decoration-only and move the `.muted-2` and `.ev-empty` text uses to `--muted`.
6. **Elevation set.** Keep `--shadow` as level 1 and name the two others already used inline: `--shadow-2` (drawer, popover: `0 8px 24px rgb(var(--shadow-rgb) / .16)`) and `--shadow-3` (dialog: `0 20px 40px rgb(var(--shadow-rgb) / .25)`).
7. **Undefined tokens.** `--accent-soft` (board.css, address suggestions) and `--mono` (admin.css) are used but never defined; the fallbacks are what renders. Define them or replace them (`--info-bg` for the suggestion highlight).
8. **Motion.** Add `@media (prefers-reduced-motion: reduce)` that turns off `hl-fade` and any future transitions, and a duration token (`--motion-short: 150ms`, M3 short3).
9. **Docs page theme.** `pages/docs/docs.css` hard-codes light-theme hex values; it should use the tokens so the API browser follows dark mode.
10. **Duplicate helpers.** `.sr-only` (portal) and `.visually-hidden` (shared) do the same job; keep `.visually-hidden`.
