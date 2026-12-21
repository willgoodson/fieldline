# Research notes: Airbnb DLS, Material Design 3, and supporting heuristics

The guidance in SKILL.md comes from these notes. Each section ends with what it means for Fieldline.

**How this was gathered (2026-12-15).** The research session could not open airbnb.design, m3.material.io or nngroup.com directly; their hosts are not on the session's network allowlist. The page content was read through web search results, which quote and summarize those pages, and each claim below names the page it came from. The Material 3 numbers (type scale, shape, elevation, state opacity, motion, component sizes) were read from Google's own token files in the `@material/web` 2.5.0 npm package (`tokens/versions/latest/sass/*.scss`), which come from the same token source as m3.material.io. To re-verify against the live pages, allow those hosts in the environment's network settings.

## Contents

1. Airbnb Design Language System
2. Material Design 3
3. Google web guidance (web.dev)
4. Nielsen heuristics and progressive disclosure
5. WCAG 2.2 AA minimums
6. Sources

## 1. Airbnb Design Language System (DLS)

**What it is.** Airbnb's DLS is a set of components defined by shared principles and patterns. It gives design and engineering a shared vocabulary so they can iterate quickly. It starts from shared primitives (type, colour, spacing) and grows into a component library that works across platforms, screen sizes and languages. Karri Saarinen's "Building a Visual Language" (2016) argues that a unified design system is essential to building better and faster, and describes the language as an evolving ecosystem rather than a fixed set of rules. ("Building a Visual Language"; "The Way We Build")

**The four principles.** ("The Way We Build"; Google Design, "Airbnb: Communicating Clarity and Charm")

- **Unified**: each piece is part of a larger whole. No one-off components; every element fits the system.
- **Universal**: works for everyone, in every region and language; welcoming and accessible.
- **Iconic**: focused and bold in design and function. Clarity first.
- **Conversational**: motion and copy that communicate, like a person would.

Unified and universal set how patterns are defined. Iconic and conversational set the system's character.

**Practices worth copying.**

- Text over ambiguous icons: the team "leaned on text and translation" instead of relying on icons that might be misread. (Google Design case study)
- They streamlined the essential tasks and made every element fit a larger system. They also replaced Android's left-side navigation with a bottom bar, so iOS and Android matched. (Google Design case study)
- Accessibility lives in the components. When one component is fixed, every page that uses it gets the fix. Example: the section header component is marked as an accessibility heading in its own code. (Airbnb Engineering, "Making Airbnb's Android app more accessible")
- Components that take an accessible description have no default value for it. Each caller has to decide what the description is, or pass null on purpose. (same)
- Loading and loaded states are announced through live regions. (same)
- Components are screenshot-tested at larger font sizes. (same)
- Text resizing (WCAG 1.4.4): on the web, Airbnb scales font sizes in rem rather than scaling the whole layout. Scaling everything acts like browser zoom and breaks phone layouts. (Airbnb Engineering, "Rethinking text resizing on web")
- Inclusive design is defined as consciously designing products that do not create barriers to belonging. New designers try the product with a screen reader and their eyes closed. (airbnb.design inclusion pages, "Values-Driven Design")

**For Fieldline.** Build and fix in `shared/` so every page gets the change (unified). Put accessible names, heading semantics and live regions into shared components. Prefer a short text label to a lone glyph. Keep text sizes such that 200% text zoom does not break the field app.

## 2. Material Design 3

### Layout and spacing

- Spacing is measured on an **8dp scale**, and **4dp** is the step for density and small component details. Higher density usually means taking 4dp off the top and bottom padding or the height. (M3 Spacing; Grids & spacing / density)
- Prefer padding and gap on the parent container to margins on the children. (M3 Spacing)
- Card side padding is 16dp. Divider insets are commonly 16dp. (M3 Cards and Divider specs)
- Breakpoints (window size classes): **compact under 600**, **medium 600 to 839**, **expanded 840 to 1199**, large 1200 to 1599, extra-large 1600 and up. Use one pane at compact and medium and two at expanded and wider. Two panes at medium "can reduce usability" when information is dense. (M3 Breakpoints / Applying layout)
- Navigation: a bar at compact; a rail at medium and wider. (M3 Breakpoints)

### Typography (token values from `@material/web`)

| Role | Size / line height |
|---|---|
| title-large | 22 / 28px |
| title-medium | 16 / 24px |
| body-large | 16 / 24px |
| body-medium | 14 / 20px |
| body-small | 12 / 16px |
| label-large | 14 / 20px |
| label-medium | 12 / 16px |
| label-small | 11 / 16px |
| headline-small | 24 / 32px |
| headline-medium | 28 / 36px |

Five roles (display, headline, title, body, label), each with three sizes. Display is for short, important text or numbers. Title is for medium-emphasis short text. Body is for longer passages. Label is for small utility text such as button labels. Line height is about 1.2x for titles and headlines and about 1.5x for body and label. (M3 Typography)

### Colour roles

- **Primary** is for the most prominent components: high-emphasis buttons and active states. "On primary" is the role for text and icons placed on it. (M3 Color roles)
- **Error** draws attention and signals urgency. The error-container role is the fill, and the "on" roles are for content placed on it. (M3 Color roles)
- **Surface** is the default background. On-surface and on-surface-variant are for text and icons. The five surface-container tiers, lowest to highest, build hierarchy and nesting. (M3 Color roles)
- Do not put text directly in a container role that was not designed to carry it. Avoid fixed accent colours where contrast matters, because they do not adapt between light and dark. (M3 Color roles)

### Elevation

- There are six levels: 0, 1, 2, 3, 4 and 5 (shadow offsets of 0, 1, 3, 6, 8 and 12px). Components at rest use levels 0 to 3; levels 4 and 5 are for hover and drag. (M3 Elevation; token file)
- M3 shows separation with **tonal surface differences by default**. Shadows are used "only when required to create additional protection against a background or to encourage interaction". "Less is more." (M3 Elevation; "Tone-based surfaces" blog)
- Dialogs have the highest elevation in the product. (M3 Elevation)

### Shape (token values)

Corner radii: none 0, extra-small 4, small 8, medium 12, large 16, extra-large 28, full 9999px. Dialogs use extra-large. Lists use large. Snackbars use extra-small.

### State layers and focus (token values)

Hover 8%, focus 10%, pressed 10%, dragged 16%, disabled 38% opacity. The focus indicator is 3px thick with a 2px outer offset.

### Motion (token values)

Durations: short 50 to 200ms, medium 250 to 400ms, long 450 to 600ms. Use short durations for small state changes.

### Components

- **Buttons**: each screen should have a single prominent button for the primary action. Use the filled style sparingly, ideally for one action on a page. The emphasis tiers are high (filled), medium (outlined or tonal) and low (text). The primary action stays the most prominent at every breakpoint. In toolbars, avoid emphasizing more than one action. (M3 Buttons; Toolbars)
- **Cards**: one card covers one topic. Do not force content into cards when spacing, headlines or dividers would make a simpler hierarchy. (M3 Cards)
- **Lists** (tokens): one-line items are 56px tall, two-line 72px and three-line 88px.
- **Tabs**: tabs group related content at the same level of hierarchy. Do not use them for sequential content that has to be read in order. Primary tabs are top-level destinations. Secondary tabs sit inside a content area. Avoid more than four at once. (M3 Tabs)
- **Dialogs**: they interrupt with urgent information, details or actions, such as alerts, quick choices and confirmations. Do not use a dialog for low- or medium-priority information; use a snackbar. Show field errors inline in the dialog, and put general errors (for example, connection lost) in a basic dialog. Full-screen dialogs are for compact screens and multi-step tasks. (M3 Dialogs; Snackbar; Text fields)
- **Bottom sheets**: a modal sheet blocks the app until it is dismissed, like a dialog on a phone. A standard sheet does not block, so the user can work in the sheet and the main UI together. At medium and wider, a side sheet can hold the same content. On large screens a menu often fits better than a bottom sheet. (M3 Bottom sheets)
- **Snackbars**: at the bottom, in front of content, one at a time. At most one action (Undo is the typical one). A snackbar with an action stays until acted on; one without disappears on its own. Do not use icons or a filled button in it. Keep it to one or two lines. Auto-dismissing snackbars can be missed, so repeat the message inline or make it actionable. (M3 Snackbar)
- **Text fields**: every field has a label, always visible. Mark required fields with an asterisk and explain the asterisk once. Error text replaces the supporting text rather than adding a line, so the layout does not shift. Write the error to avoid the most likely mistake. An error icon is strongly recommended. (M3 Text fields)
- **Progress**: nothing under 200ms. A loading indicator from 200ms to 5s. A determinate progress indicator over 5s, once progress is known. A determinate indicator must reflect real progress. (M3 Progress indicators; Loading indicator)
- **Snackbar size** (tokens): 48px for one line, 68px for two. **Navigation bar** (tokens): 80px tall.

### Accessibility in M3

- Touch targets are at least **48x48dp**, even when the visible icon is 24dp. Density must not shrink targets below that. Chips with two actions are at least 88dp wide so that each target gets 48dp. (M3 accessibility pages; Density)
- An icon needs 3:1 contrast against its surface. Text needs 4.5:1. (M3 Icon buttons; Date pickers)

**For Fieldline.** The 4px step and the 600/840 breakpoints give a reason for the spacing and breakpoint recommendations in `tokens.md`. Use tonal surfaces (`--bg` / `--panel` / `--panel-raised` / `--subtle`) before shadows. Use one filled button per view. A drawer is M3's side sheet, and a phone full-screen view is a full-screen dialog. Toasts are snackbars, so do not put critical information only in a toast.

## 3. Google web guidance (web.dev)

- **Tap targets**: about 48 device-independent pixels, using padding when the icon is smaller. Leave about 8px between targets. Lighthouse flags targets under 48x48 that crowd their neighbours. (web.dev "Accessible tap targets"; Lighthouse tap-targets)
- **Forms**: every control has a label, placed above the control so the form scans quickly. A placeholder is not a label. Use `autocomplete` wherever a value exists, and keep `name` and `id` stable. Pick `type` so the right keyboard appears (`email`, `tel`). For numeric codes use `type="text"` with `inputmode="numeric"`, not `type="number"`. Validate inline as the user goes and again on submit. Do not disable the submit button until the form is valid, or people think the page is broken. Always validate on the server too. Use `autocomplete="current-password"` or `"new-password"`. (web.dev Learn Forms; Sign-in form, Payment and address form best practices)
- **Colour and focus**: 4.5:1 for text, 3:1 for large text and essential icons. Never use colour alone; a red underline alone fails. Focus indicators need 3:1. Use `:focus-visible` so keyboard users always see focus. (web.dev Learn Accessibility: Color and contrast; Keyboard focus)
- **Core Web Vitals** (75th percentile, mobile and desktop counted separately): **LCP 2.5s or less**, **INP 200ms or less**, **CLS 0.1 or less**. Poor is LCP over 4s, INP over 500ms or CLS over 0.25. (web.dev Web Vitals; LCP; INP; CLS; "Defining the thresholds")

**For Fieldline.** On a phone with weak signal, the field app's interaction speed (INP) matters more than polish. Reserve space for content that loads late, so cards do not jump (CLS). Use `inputmode` for quantities and codes.

## 4. Nielsen heuristics and progressive disclosure

The ten heuristics are broad rules of thumb, not specific guidelines. (NN/G "10 Usability Heuristics")

1. Visibility of system status
2. Match between the system and the real world
3. User control and freedom (undo, cancel)
4. Consistency and standards
5. Error prevention. Remove error-prone conditions, or check for them and confirm before the user commits.
6. Recognition rather than recall. Keep options visible to reduce memory load.
7. Flexibility and efficiency of use
8. Aesthetic and minimalist design. "Every extra unit of information … competes with the relevant units of information and diminishes their relative visibility."
9. Help users recognize, diagnose and recover from errors
10. Help and documentation

**Progressive disclosure** (NN/G "Progressive Disclosure"; "Usability heuristics applied to complex applications"; "Training wheels UI")

- Move advanced or rarely used features to a secondary screen. This makes an application easier to learn and less error-prone, and it improves learnability, efficiency and error rate.
- Show everything users often need up front, so they only rarely have to go to the secondary display.
- Give users a visible, clearly labelled control to reveal what is hidden.
- Staged disclosure: reveal dependent options only once the controlling choice is made, for example advanced settings after a checkbox is ticked.
- If a design needs three or more levels, simplify it.
- People did better with advanced features when they started with a smaller core set (the training-wheels study).

## 5. WCAG 2.2 AA minimums relevant here

- **1.4.3 Contrast (minimum)**: 4.5:1 for text, 3:1 for large text.
- **1.4.11 Non-text contrast**: 3:1 for UI component boundaries, states and meaningful graphics. This does not apply to inactive components.
- **1.4.4 Resize text**: text works at 200%.
- **1.4.10 Reflow**: no two-dimensional scrolling at 320 CSS pixels wide. Data tables are an allowed exception.
- **2.4.7 Focus visible**. **2.4.11 Focus not obscured (minimum)**: a focused item is not entirely hidden by author content such as sticky headers, footers or non-modal panels.
- **2.5.7 Dragging movements**: anything done by dragging also works with a single pointer without dragging. The dispatch board's drag-to-book needs a click or tap path, such as the Book button.
- **2.5.8 Target size (minimum)**: 24x24 CSS px, or enough spacing. This is the legal floor; 44 to 48px is the field target.
- **3.3.1 Error identification** and **3.3.3 Error suggestion**. **3.3.7 Redundant entry**: do not ask again for what the user already entered in the same process. **3.3.8 Accessible authentication (minimum)**: no cognitive tests to sign in; allow paste and password managers.
- **4.1.3 Status messages**: status messages must be announced without moving focus (`role="status"` / `aria-live`).

(W3C WCAG 2.2; What's new in 2.2; Understanding 2.4.11, 2.5.8, 1.4.3, 1.4.11)

## 6. Sources

Airbnb
- https://airbnb.design/building-a-visual-language/ (Karri Saarinen, 2016)
- https://airbnb.design/the-way-we-build and https://medium.com/airbnb-design/the-way-we-build-511b713c2c7b
- https://airbnb.design/values-driven-design and https://airbnb.design/tag/inclusion/
- https://design.google/library/airbnb-communicating-clarity-and-charm
- https://medium.com/airbnb-engineering/making-airbnbs-android-app-more-accessible-75618172be6
- https://medium.com/airbnb-engineering/rethinking-text-resizing-on-web-1047b12d2881

Material Design 3
- https://m3.material.io/styles/spacing/overview
- https://m3.material.io/foundations/layout/grids-spacing/density
- https://m3.material.io/foundations/layout/applying-layout (breakpoints)
- https://m3.material.io/foundations/layout/scaffold/panes
- https://m3.material.io/styles/typography/applying-type
- https://m3.material.io/styles/color/roles
- https://m3.material.io/styles/elevation/applying-elevation and https://m3.material.io/blog/tone-based-surface-color-m3
- https://m3.material.io/components/buttons/guidelines
- https://m3.material.io/components/cards/guidelines
- https://m3.material.io/components/tabs/guidelines
- https://m3.material.io/components/dialogs/guidelines
- https://m3.material.io/components/bottom-sheets/guidelines
- https://m3.material.io/components/snackbar/guidelines
- https://m3.material.io/components/text-fields/guidelines
- https://m3.material.io/components/progress-indicators/guidelines and https://m3.material.io/components/loading-indicator/guidelines
- https://m3.material.io/components/icon-buttons/accessibility
- Token values: npm package `@material/web` 2.5.0, `tokens/versions/latest/sass/` (`_md-sys-typescale.scss`, `_md-sys-shape.scss`, `_md-sys-elevation.scss`, `_md-sys-state.scss`, `_md-sys-state-focus-indicator.scss`, `_md-sys-motion.scss`, `_md-comp-list.scss`, `_md-comp-snackbar.scss`, `_md-comp-dialog.scss`, `_md-comp-navigation-bar.scss`)

Google web guidance
- https://web.dev/articles/accessible-tap-targets
- https://web.dev/learn/forms/design-basics
- https://web.dev/articles/sign-in-form-best-practices
- https://web.dev/articles/payment-and-address-form-best-practices
- https://web.dev/learn/accessibility/color-contrast
- https://web.dev/learn/accessibility/focus/
- https://web.dev/articles/vitals and https://web.dev/articles/defining-core-web-vitals-thresholds

Heuristics and standards
- https://www.nngroup.com/articles/ten-usability-heuristics/
- https://www.nngroup.com/articles/progressive-disclosure/
- https://www.nngroup.com/articles/usability-heuristics-complex-applications/
- https://www.w3.org/TR/WCAG22/
- https://www.w3.org/WAI/standards-guidelines/wcag/new-in-22/
- https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum.html
- https://www.w3.org/WAI/WCAG22/Understanding/focus-not-obscured-minimum.html
- https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum.html
- https://www.w3.org/WAI/WCAG22/Understanding/non-text-contrast.html
