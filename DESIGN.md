---
name: MailVault
description: A local-first mail client whose interface is a dark desk — where every saturated colour is a claim about who holds your mail.
colors:
  accent: "#6366f1"
  accent-hover: "#5d53dc"
  accent-text: "#a5b4fc"
  accent-fill: "#4f46e5"
  accent-tint: "#262759"
  local: "#10b981"
  local-tint: "#0c3f33"
  server: "#3b82f6"
  server-tint: "#1b3360"
  only-copy: "#fbbf24"
  only-copy-tint: "#4d3d17"
  bg: "#0a0a12"
  surface: "#15151f"
  surface-hover: "#1e1e2c"
  border: "#2e2e45"
  border-strong: "#5f5f8a"
  input-bg: "#0a0a12"
  text: "#e8e8ef"
  text-muted: "#a0a0b6"
  text-on-tint: "#c9c9d8"
  success: "#22c55e"
  success-tint: "#113e27"
  warning: "#fb923c"
  warning-tint: "#4d301e"
  danger: "#f87171"
  danger-fill: "#dc2626"
  danger-hover: "#b91c1c"
  danger-tint: "#4d272d"
  chat-sent-bg: "#4338ca"
  chat-received-bg: "#1e1e2c"
typography:
  display:
    fontFamily: "Instrument Sans, system-ui, sans-serif"
    fontSize: "1.5rem"
    fontWeight: 700
    lineHeight: 1.2
  headline:
    fontFamily: "Instrument Sans, system-ui, sans-serif"
    fontSize: "1.25rem"
    fontWeight: 600
    lineHeight: 1.3
  title:
    fontFamily: "Instrument Sans, system-ui, sans-serif"
    fontSize: "1.125rem"
    fontWeight: 600
    lineHeight: 1.4
  body:
    fontFamily: "Instrument Sans, system-ui, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: 1.5
  label:
    fontFamily: "Instrument Sans, system-ui, sans-serif"
    fontSize: "0.75rem"
    fontWeight: 500
    lineHeight: 1.4
  micro:
    fontFamily: "Instrument Sans, system-ui, sans-serif"
    fontSize: "0.6875rem"
    fontWeight: 500
    lineHeight: 1.3
    letterSpacing: "0.01em"
  mono:
    fontFamily: "JetBrains Mono, ui-monospace, SFMono-Regular, monospace"
    fontSize: "0.8125rem"
    fontWeight: 400
    lineHeight: 1.5
rounded:
  xs: "4px"
  sm: "6px"
  md: "8px"
  lg: "12px"
  xl: "16px"
  full: "9999px"
spacing:
  hair: "4px"
  xs: "6px"
  sm: "8px"
  md: "12px"
  lg: "16px"
  xl: "20px"
  xxl: "24px"
components:
  button-primary:
    backgroundColor: "{colors.accent-fill}"
    textColor: "#ffffff"
    typography: "{typography.body}"
    rounded: "{rounded.md}"
    padding: "8px 16px"
  button-primary-hover:
    backgroundColor: "{colors.accent-hover}"
    textColor: "#ffffff"
  button-secondary:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text}"
    typography: "{typography.body}"
    rounded: "{rounded.md}"
    padding: "10px 16px"
  button-secondary-hover:
    backgroundColor: "{colors.surface-hover}"
    textColor: "{colors.text}"
  button-danger:
    backgroundColor: "{colors.danger-fill}"
    textColor: "#ffffff"
    typography: "{typography.body}"
    rounded: "{rounded.md}"
    padding: "10px 16px"
  button-icon:
    backgroundColor: "transparent"
    textColor: "{colors.text-muted}"
    rounded: "{rounded.md}"
    padding: "8px"
  button-icon-hover:
    backgroundColor: "{colors.surface-hover}"
    textColor: "{colors.text}"
  input-text:
    backgroundColor: "{colors.input-bg}"
    textColor: "{colors.text}"
    typography: "{typography.body}"
    rounded: "{rounded.md}"
    padding: "8px 12px"
  chip-folder:
    backgroundColor: "transparent"
    textColor: "{colors.text}"
    typography: "{typography.label}"
    rounded: "{rounded.full}"
    padding: "4px 10px"
  chip-folder-active:
    backgroundColor: "{colors.accent}"
    textColor: "#ffffff"
    rounded: "{rounded.full}"
    padding: "4px 10px"
  chip-custody-local:
    backgroundColor: "{colors.local-tint}"
    textColor: "{colors.local}"
    rounded: "{rounded.sm}"
    size: "20px"
  chip-custody-server:
    backgroundColor: "{colors.server-tint}"
    textColor: "{colors.server}"
    rounded: "{rounded.sm}"
    size: "20px"
  chip-custody-only-copy:
    backgroundColor: "{colors.only-copy-tint}"
    textColor: "{colors.only-copy}"
    rounded: "{rounded.sm}"
    size: "20px"
  band-custody-only-copy:
    backgroundColor: "{colors.only-copy-tint}"
    textColor: "{colors.text-on-tint}"
    typography: "{typography.label}"
    padding: "6px 12px"
  card-panel:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text}"
    rounded: "{rounded.lg}"
    padding: "20px"
  dialog:
    backgroundColor: "{colors.bg}"
    textColor: "{colors.text}"
    rounded: "{rounded.xl}"
    padding: "24px"
    width: "448px"
  row-email:
    backgroundColor: "{colors.bg}"
    textColor: "{colors.text}"
    typography: "{typography.body}"
    padding: "0 16px"
    height: "56px"
  row-email-unread:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text}"
    height: "56px"
  chat-bubble-sent:
    backgroundColor: "{colors.chat-sent-bg}"
    textColor: "#ffffff"
    typography: "{typography.body}"
    rounded: "{rounded.lg}"
    padding: "8px 12px"
  chat-bubble-received:
    backgroundColor: "{colors.chat-received-bg}"
    textColor: "{colors.text}"
    typography: "{typography.body}"
    rounded: "{rounded.lg}"
    padding: "8px 12px"
---

# Design System: MailVault

## Overview

**Creative North Star: "The Night Desk"**

MailVault is a dark room with one lamp on it and four things on the desk worth looking at. The ground is near-black with a blue cast (`bg`), surfaces step up from it in barely-there increments, and the saturated colour that survives on that field is doing exactly one job: telling you who holds a copy of your mail. People sit in this app for hours, moving thousands of messages between a server they do not control and a vault they do — the interface has to stay legible at 2am and has to answer *where does this live* before anyone reads a word.

Colour here is a claim, not decoration. Four named roles carry the whole system: **Vault Emerald** says the message is on your disk, **Server Blue** says it is on someone else's machine, **Only-Copy Gold** says the server no longer has it and this file is all that is left, and **Desk Lamp Indigo** marks the live thing — what is selected, focused, or about to happen. Each role owns a solid tint surface, so a custody chip, a washed row and a reading-pane band can all state the same claim at three different scales without any of them being a guess about what is behind it. Status colours (green, orange, red) exist alongside and are deliberately outside that vocabulary; they describe an *operation*, never a location.

Density is deliberate and high. Rows are 56px (52px compact), body text is 14px, labels 12px, and the list stays smooth past 17,000 messages. This is a working instrument, not a showcase: nothing decorative, nothing that costs a frame in a virtualized scroll, nothing that makes a person hunt for the state of their own archive. The one derived fill in the entire system is the per-account identity wash, and only because the user picks that colour and no token can precompute it.

It is explicitly **not** webmail (no promo chrome, no tabbed inbox, no Material bounce), **not** a consumer Electron app (no gradient hero buttons, no illustrations, no mascots), and **not** backup-utility grey (progress bars are not a personality).

**Key Characteristics:**
- Dark-first: `[data-theme="dark"]` is `:root`; light is a full, equal second theme, not an afterthought. `darkMode` is bound to `[data-theme="dark"]`, never to the OS.
- Four named colour roles — vault, server, only-copy, live — and every saturated hue on screen is one of them.
- Every role owns a **solid** tint surface. No stacked alpha for a custody claim: text contrast on a tint is a fixed number, not whatever happened to be behind it.
- Depth by tone and hairline, not by shadow.
- 14px body, 12px label, 8px rhythm; high information density at rest.
- Motion is short and functional: 150–200ms fades, spring-eased overlays, and `prefers-reduced-motion` is honoured in both CSS and Framer Motion.
- One authored moment, and it is custody changing hands: the chip, the row and the reading-pane band hand over together when a message becomes yours.

## Colors

An indigo-cast near-black field carrying four named roles, each with a solid tint surface, plus a separate status vocabulary that is never allowed to mean custody. Values in the frontmatter are the dark theme (`:root` / `[data-theme="dark"]`); the light theme redefines every one of the same token names in `src/styles/index.css` and is equally normative.

### Primary
- **Desk Lamp Indigo** (`accent`): the live thing. Active folder, focus ring, selection highlight, control borders, the 2px left edge on a selected row, the checkbox and toggle fills. It splits three ways for contrast and the split is load-bearing: `accent` is the *identity* value (rings, borders, tints, edges), `accent-text` is indigo **as text or an icon** on a dark surface (9.09:1 on `surface`), and `accent-fill` is indigo **as a filled control under white text** (6.29:1 against white). `accent-hover` is the hover pair for both fills. In light theme `accent-text` deepens to the same value as `accent-hover` so it survives a white ground.

### Optional Graphite palette

Settings → Appearance → Colors offers Indigo, Graphite and Teal, each with light and dark modes. Graphite is the default for new installs. Graphite uses warm neutral surfaces, violet controls and a subdued green-grey selection; the existing server, vault, only-copy and operation colors retain their meanings. Theme and palette persist independently. Palette previews use the same CSS tokens as the workspace. Dark email rendering uses the selected palette in single-message, thread, expanded and standalone-window readers, including a dark email inside a light app. Light email rendering preserves white paper. JavaScript iframe colors in `src/utils/mailChrome.js` are checked against the CSS tokens.

Graphite dark uses `bg #121313`, `surface #1b1d1c`, `text #edece7`, and `text-muted #a3aaa4`. Graphite light uses `bg #f4f3ee`, `surface #fffefa`, `text #252c27`, and `text-muted #566057`. Both use `accent-fill #6351a8`; token definitions in `src/styles/index.css` are authoritative. Ordinary, hovered and selected text meets 4.5:1 in all four combinations. Filled controls use separate hover colors; links retain `accent-text` and underline on hover.

### Optional Teal palette

Teal is the third palette, cut from the teal app icon option, and an extra set rather than a replacement. Graphite, with its violet accent, matches the default purple icon. Dark uses teal-cast ink: `bg #0a1517`, `surface #111f22`, `text #e6f1f2`. Light uses cream paper: `bg #f4f1e8`, `surface #fffdf8`, `text #14282b`. Filled controls use `accent-fill #0b6f80` in dark and the teal icon's own `#07535c` in light, both holding white labels above 4.5:1. Teal sits between Vault Emerald and Server Blue, so the accent is held at hue 186 to 191, slightly bluer than the icon, and `paletteSeparation.test.js` keeps every palette's accent, accent text and tint at a CIEDE2000 distance of 5.5 or more from the custody colours and their tints. Insights charts and chat bubbles follow the accent, dark mail renders on `#0a1517`, and custody and status colours keep their meaning. Token definitions in `src/styles/index.css` are authoritative.

### Secondary — the custody vocabulary
- **Vault Emerald** (`local`): the message is in your vault, on your disk. `HardDrive` glyph, the filled backup dot, archive affordances, the fill of the custody meter.
- **Server Blue** (`server`): the message is on the server and only there. `Cloud` glyph, and the track of the custody meter — the track *is* the server side of the claim, so it is mixed to 45% against the surface rather than left at its tint, where it vanished.
- **Only-Copy Gold** (`only-copy`): the server no longer has this message. `CloudOff` glyph — its own shape, not the vault's, because emerald and gold converge under deuteranopia and the tooltip is hover/focus-only. This is the loudest claim the UI can make and it requires proof (see The Proof Rule).

Each of the three owns a tint (`local-tint`, `server-tint`, `only-copy-tint`) used by the 20×20 custody chip, by the reading pane's custody band, and by the selected Server or Vault segment of the message list header's source switch (All mail keeps `surface-hover`). The custody claim stops there: the list row keeps the ordinary `surface`/`surface-hover`/unread ground, so nothing competes with the glyph that carries the meaning.

### Tertiary — status, never custody
- **Confirm Green** (`success`) for a completed operation, **Caution Orange** (`warning`) for degraded, rate-limited, unverified or quota conditions, **Destructive Red** (`danger` as text/icon at 6.55:1, `danger-fill` under white at 4.83:1). Each has a solid tint. Orange was deliberately re-cut from the old amber precisely so that it could never be mistaken for the only-copy claim it used to carry.

### Neutral — the Midnight Ink family
- **Midnight Ink** (`bg`): the window ground, and the inside of text inputs (`input-bg` is the same value in dark) so fields read as cut into the desk rather than raised off it.
- **Ink Surface** (`surface`): panels, sidebars, unread rows, settings cards — one step up from the ground.
- **Ink Raised** (`surface-hover`): hover fills, code blocks, secondary chips — one step above that. This is the bar every tint has to beat.
- **Hairline** (`border`): the structural division between panes, rows and panels. Always 1px.
- **Control Boundary** (`border-strong`): the *only* other stroke colour, at 3.01:1 on `surface` (3.51:1 in light) so an unchecked checkbox and an off toggle are perceivable controls rather than suggestions.
- **Paper** (`text`) and **Half-Light** (`text-muted`): primary and secondary text; muted also carries every icon at rest.
- **Ink on Tint** (`text-on-tint`): secondary text on *any* tinted surface. Grey muted falls to ~3.17:1 on the raised tints, and grey on a coloured surface is wrong regardless.

### Named Rules

**The Four Roles Rule.** Saturated colour on this field means one of four things: in your vault (emerald), on the server (blue), nowhere but here (gold), or live right now (indigo). A fifth saturated hue does not get invented — it gets argued for as a fifth role or it stays `text-muted`.

**The Proof Rule.** Gold is a claim about the *server*, so it may only render when server state was actually verified: `describeMessageState` requires `source === 'local-only' && serverKnown`. Absence of local knowledge is not proof of server absence; render the calm vault state and say "Server copy not verified yet" in the tooltip. This rule is the reason an account switch no longer flashes "deleted from server" across the whole list.

**The One Claim Rule.** `describeMessageState` in `src/components/email/MessageStateIcon.jsx` is the *single* source of a custody claim. The row chip, the row wash (`EmailRow.jsx`), the tooltip, and the reading-pane band (`EmailViewer.jsx`, `data-testid="email-custody-band"`) all call it and all read the message's own `isArchived` / `source`. Nothing may derive custody from a store set, a selection field, or a local boolean — two carriers of the same provenance is two claims, and they will contradict each other on screen. (They did: the band read `selectedEmailSource`, whose contract silently includes `'header-only'` as a *loading* state, and rendered "Saved in your vault" over a row whose own glyph said "your only copy".)

**The Solid Tint Rule.** Every custody and status surface is a precomputed solid, never alpha over an unknown ground, so the text contrast on it is a fixed number. Each tint must also clear `surface-hover` by a visible margin — plain hover measures 1.10:1 against `surface`, and at their first values the tints measured 1.06–1.17:1, which made "where your mail lives" indistinguishable from "the mouse is here". The thinnest margin in the shipped set is `accent-tint` at 1.19:1; the custody three sit at 1.32–1.56:1.

**The Status-Is-Not-Custody Rule.** Green, orange and red describe an *operation* — it finished, it is degraded, it will destroy something. They never describe where a message lives, and the custody three never describe an operation.

### Open Decision — the hue collision, unresolved on purpose

Vault Emerald (`#10b981`) and Confirm Green (`#22c55e`) are **1.11:1** apart in the dark theme (1.08:1 in light). Only-Copy Gold (`#fbbf24`) and Caution Orange (`#fb923c`) are **1.36:1** apart (1.07:1 in light). They are near-indistinguishable as hues, and they **co-occur**: `Sidebar.jsx` can put a green `CheckCircle2` / orange `AlertCircle` backup indicator (with the End of row preference) on the same account row that the identity spine and vault language sit on, and `settings/BackupVerificationTree.jsx` renders `bg-mail-local-tint text-mail-local` for a complete branch directly beside `text-mail-success` and `bg-mail-warning-tint text-mail-warning` for an incomplete one.

"Status is never custody" is currently enforced by **rule, by context, and by the distinct glyph** — not by hue. That is a deliberate position, not an oversight: separating the pairs by hue would mean either moving the vault off emerald (the colour the website also teaches) or moving success off green (the one convention every user already has). This is recorded so nobody later mistakes it for a defect and silently "fixes" it, and so nobody assumes the collision was never measured. Reopening it is a decision, not a cleanup.

### Contrast floors

The palette is checked as a *system*, not colour by colour. Every value must clear all of these:

- Text on its surface ≥ 4.5:1; `text` measures 14.86:1 and `text-muted` 7.07:1 on `surface`.
- A role colour used as an icon **on its own tint** ≥ 3:1 — emerald 4.67:1, blue 3.38:1, gold 6.30:1, indigo 3.10:1.
- `text-on-tint` ≥ 4.5:1 on every tint. **The worst case is the gold hover row, not any flat tint** — 5.08:1 dark, 4.81:1 light. Check it there.
- A filled control's label ≥ 4.5:1: that is what `accent-fill` and `danger-fill` exist for.
- Every tint > plain hover (1.10:1) against `surface`.

**Known drift to remove, not to copy:** two call sites still put white text on `bg-mail-accent` rather than `bg-mail-accent-fill` (`settings/MailStorageLocation.jsx`, `settings/MigrationSettings.jsx`), which measures 4.47:1 — just under the floor the fill token was cut to guarantee. Separately, `--mail-text-on-tint` has exactly one consumer (the custody band) and the `.border-mail-strong` utility class is declared with zero users, though `--mail-border-strong` itself is live inside `.custom-checkbox` and `.toggle-switch`. The tokens are the system; the coverage is incomplete.

### The account identity colour

An account's identity colour is **not** part of the four roles and is the one place a user picks a hue. `AVATAR_COLORS` in `src/stores/settingsStore.js` avoids reserved custody and status values. Identity colour belongs to the account avatar; the selected row uses the shared accent tint and readable accent text. Connection and backup indicators retain their own glyphs and accessible labels so identity, selection, connection, and custody stay distinct.

### Surface divergence, recorded not blessed

The marketing site (`index.html`, `website/`) uses **Inter**, not Instrument Sans. The two surfaces now share **the indigo and the custody trio** — and nothing else. The site's `--vault` (`#065f46`) is the same value as the app's light-theme `--mail-local`, deliberately: one emerald across both surfaces. `website/src/tailwind.css` carries `.lamp-text` / `.lamp-bg` as **solid** indigo (the indigo→violet→purple gradient that headlined every page is retired), `.c-vault` / `.c-server` / `.c-onlycopy` to colour custody words inside running copy, and `.custody-rule` — three solid flex fields with a 2px gap, because butted together at 3px tall they read as the gradient this system just removed. **There are zero gradients across app chrome and all 43 built HTML pages.** Any further alignment between the two surfaces is a decision to be made deliberately, not drifted into.

## Typography

**Display / Body Font:** Instrument Sans (fallback `system-ui, sans-serif`), self-hosted as a variable face at weights 400–700 via `src/styles/fonts.css` — no third-party request on launch, and the app's own chrome renders correctly offline.

Instrument Sans is the **default**, not the only face: Settings > Appearance > Text lets the user pick another bundled OFL font (Inter, Atkinson Hyperlegible Next, IBM Plex Sans, Source Sans 3, the system font, or a coding mono) and a whole-UI text size. Chrome reads the choice through `var(--app-font, …)` (`src/utils/appFont.js`), so new CSS must use `font-display`/the body font, never a hardcoded family.

**Label/Mono Font:** JetBrains Mono (fallback `ui-monospace, SFMono-Regular, monospace`) for message IDs, raw headers, paths, and `.eml` internals. The TipTap editor's own code blocks use the `ui-monospace` stack directly.

**Character:** Instrument Sans is a grotesque with slightly narrow, evenly-weighted letterforms — it holds up at 12px in a dense list, which is most of what this app asks of it. The pairing reads as engineering-adjacent rather than editorial: type is here to be scanned, and the mono is reserved for the moments where the app shows you the actual bytes it stored.

### Hierarchy
- **Display** (700, 1.5rem/24px): app-level titles and onboarding headlines. Rare — six occurrences in the entire client.
- **Headline** (600, 1.25rem/20px): section headers in full-screen surfaces like Settings.
- **Title** (600, 1.125rem/18px): dialog and modal titles, panel headers.
- **Body** (400, 0.875rem/14px, 1.5): the workhorse — subjects, sender names, message text, buttons, inputs. Over 500 usages; if a size is not obviously something else, it is this.
- **Label** (500, 0.75rem/12px): timestamps, folder chips, counts, secondary metadata, custody band text, every icon-adjacent word. Nearly as common as body.
- **Micro** (500, 0.6875rem/11px, and 10px for badge digits): unread counts, state badges, furniture inside dense rows. The floor.
- **Mono** (400, 0.8125rem/13px): raw headers, message IDs, file paths.

### Named Rules

**The 14/12 Rule.** Body is 14px and labels are 12px. Anything bigger is a title and must be one of the three heading roles; anything smaller than 11px is a badge digit, never prose.

**The One Weight Up Rule.** Emphasis comes from weight (500 → 600) and colour (`text-muted` → `text`), never from size. Unread rows go bolder, not larger, so row height never shifts under a sync.

## Layout

A three-pane desktop shell: account rail and folder sidebar on the left, virtualized message list in the middle, reading pane on the right. Panes are divided by 1px hairlines, never by gaps or shadows.

- **Rhythm:** an 8px base. `gap-2` (8px) is the default separation between adjacent controls, `gap-1` (4px) inside a control, `gap-3` (12px) between groups. Panel padding is 20px (`p-5`) or 16px (`p-4`); dialog padding is 24px (`p-6`).
- **Rows:** 56px comfortable, 52px compact, set as a user density preference. Chat sender rows 56px, topic rows 52px, nested message rows 44px. Rows are absolutely positioned inside a virtualizer (`contain: content`), so nothing in a row may change its height in response to state — including the custody wash, which is background-only for exactly this reason.
- **Dialogs:** `max-w-md` (448px) for confirmations, 480px for forms, `max-w-[92vw]` as the small-window floor. Centered, over a `black/50` scrim with `backdrop-blur-sm`.
- **Message list width:** the reading pane must survive hostile HTML mail — every column in the chain carries `min-w-0` so a wide DMARC report or a fixed-width newsletter cannot push the app sideways.
- **Responsive:** this is a resizable desktop window, not a breakpoint system. Layout adapts by pane collapse and truncation, and `truncate` is `overflow: clip` (not `hidden`) so a clipped subject can never become a silently scrolled one.

### Named Rules

**The Fixed Row Rule.** Row height is a constant the virtualizer knows. A state change may swap a glyph, a background, a colour or a weight — never a size, a wrap, or a margin. This is why the loudest claim in the app (only-copy) is delivered as a *background wash* and a fixed 20×20 chip rather than as a banner inside the row.

## Elevation & Depth

**This system conveys depth with tone and hairline, not with shadow.** Three ink steps (ground → surface → raised) plus a 1px `border` hairline carry every layer in the app: sidebar over ground, unread row over read row, hover over rest, popover over panel. There is no ambient shadow vocabulary, and none should be introduced. Custody adds a *fourth* kind of layer that is also not a shadow — a tinted solid — and it reads as "this surface is making a claim", not as "this surface is lifted".

Overlays separate from the page by *scrim*, not by lift: a `black/50` backdrop with `backdrop-blur-sm` puts the app behind glass while the dialog itself sits on the plain ground colour with one hairline border.

**Known drift, now mostly gone:** every dialog, menu and toast used to carry its own `shadow-2xl` / `shadow-xl` / `shadow-lg` — 58 elements in all. The extraction into `ui/Dialog`, `ui/Popover` and `ui/ToastShell` removed them: those primitives have no shadow vocabulary at all, and the anchored panels that stayed hand-rolled (the move-to-folder dropdown, the contacts and search panels, the state tooltip) were stripped alongside them. **17 remain**, plus 8 uses of the indigo `shadow-glow` / `shadow-glow-lg` (`0 0 20px rgba(99,102,241,0.3)` and its 40px sibling) and the `.glass` treatment (`rgba(21,21,31,0.86)` + `blur(12px)`). What is left sits on surfaces no primitive owns yet — the onboarding sheet, the bulk-progress and outbox trays, the selection bar, the in-pane loading overlays and the sidebar hover card. They are drift, not precedent: new work must not add to them, and the next pass should give each a hairline-plus-scrim treatment.

### Named Rules

**The No-Shadow Rule.** Depth is tone and hairline. If an element needs to read as "above", raise its ink one step and give it a 1px border — do not reach for a box-shadow, a glow, or a blur.

## Shapes

Soft-but-not-rounded rectangles, with a pill reserved for anything that is a piece of state rather than a place.

- **8px (`rounded-lg`)** is the default corner and by far the most used (405 occurrences): buttons, inputs, icon hit-areas, list-adjacent panels, hover fills.
- **12px (`rounded-lg` token, `rounded-xl` in code, 107 occurrences)** for containers that hold other components: settings cards, popovers, form panels.
- **16px (`rounded-xl` token, `rounded-2xl` in code, 11 occurrences)** for centered dialogs only — the largest radius in the system, and its rarity is what makes a dialog read as a dialog.
- **Pill (`rounded-full`, 163 occurrences)** for folder chips, unread counts, badges, avatars, progress tracks, the backup dot, the account spine, the custody meter, and toggle knobs. Pill means *state*, rectangle means *place or action*.
- **6px (`rounded-sm` token)** is the custody chip's corner — a fixed 20×20 box, softer than a control and harder than a badge, so it reads as a *field the glyph sits in* rather than as a button.
- **4px (`rounded-xs`)** only for the custom checkbox, and only in CSS.
- **Borders are 1px `--mail-border`**, except three jobs: the 2px indigo left border marking a selected row, the 2px `--mail-border-strong` checkbox stroke, and the 3px account identity spine.

### Named Rules

**The Hairline Rule.** Every structural division in the app is 1px of `--mail-border`. Thicker strokes are reserved for the three jobs above; a control that needs a *perceivable* boundary uses `--mail-border-strong` at 1px, not a thicker hairline.

## Components

### Buttons
- **Shape:** 8px corners (`rounded-lg`) on every variant. No pill buttons, no square buttons.
- **Primary:** `accent-fill` background, white text, 14px/600, `8px 16px` padding. Hover moves the fill to `accent-hover`; `transition-colors` only, no transform, no lift. **White text on a filled control uses `accent-fill`, never `accent`** — that is the entire reason the token is split.
- **Secondary:** `surface` fill with a 1px hairline, `text` label, 14px/500, `10px 16px`. Hover fills to `surface-hover`. This is the Cancel side of every dialog and outnumbers primary two to one.
- **Destructive:** `danger-fill` background with white text, same geometry as secondary; `danger` is the value for destructive *text and icons*. Only ever the confirming action in a dialog that names what will be destroyed.
- **Icon (ghost):** transparent, `text-muted` glyph at 12–18px, 8px padding, 8px corners. Hover fills `surface-hover` and lifts the glyph to `text`. This is the default for row and toolbar actions.
- **Disabled:** `opacity-50`, no colour change.
- **Focus:** 2px `accent` outline at 2px offset via `:focus-visible` — never suppressed, never replaced by a colour-only cue.
- **Busy:** a 12–14px `Loader` icon spinning at 1s linear, inline before the label; the label text stays.

### Chips
- **Folder chips (unified inbox):** pill, `4px 10px`, 12px/500, 1px hairline, transparent fill. Active state fills indigo with a matching indigo border and white text. Names truncate at 140px.
- **Custody chip:** the signature — see below.
- **Badges and counts:** pill, 10–11px, `accent/10`–`accent/20` fill with `accent-text`, or a status tint for status.

### Cards / Containers
- **Corner:** 12px. **Background:** `surface` on the `bg` ground. **Border:** 1px hairline. **Shadow:** none — see Elevation. **Padding:** 20px standard (`p-5`), 16px in dense contexts, 24px in dialogs.

### Inputs / Fields
- **Style:** `input-bg` fill (the ground colour in dark, white in light), 1px hairline, 8px corners, `8px 12px` padding, 14px text, `text-muted` placeholder.
- **Focus:** the border becomes `accent` over a 150ms `border-color` transition; some surfaces additionally use a 1px accent ring. Never both a ring and a glow.
- **Checkbox:** 18px, 2px `border-strong` stroke, 4px corners, indigo fill with a white check when checked, indigo border on hover.
- **Toggle:** 44×24px pill track at `border-strong` when off, `accent` when active, 20px white knob translating 20px over 200ms.
- **Range:** 6px `border` track, 16px indigo thumb, scale-1.1 on hover.

### Navigation
- **Sidebar folder rows:** 8px corners, `8px 6px` padding, 16px glyph + 14px label at `gap-2`. Rest is `text` on transparent; hover fills `surface-hover`; **active is `accent/10` fill with `accent-text`** — the accent tint plus the readable accent, not a solid fill, so the list stays quiet and the label still clears 4.5:1.
- **Accounts:** aligned rows use a colored identity avatar, optional secondary address, and the shared accent tint for selection. Collapsed accounts retain the same avatar and selected state. Backup controls remain separate from account activation.

### Lesson samples

Eight lessons carry a live sample of their own (`sample` in the registry, `components/tips/LessonSamples.jsx`, and for 20, 22, 24 and 25 `KeepSample`, `GroupsSample`, `SafetySample` and `NetworkSample` beside it), drawn by the app's own parts over the person's own mail and masked as the list masks. An explainer draws it between its points and its buttons; an option lesson above its options' line. A preview (`peekTip`) draws it inert: it searches, reads, opens and makes nothing.

- **Search (15) and Filters (16).** The search box (`SearchTagInput`, its input named apart so "/" never lands in it) runs the app's search as the person types: the same parse and operators (`subject:`, `is:starred`, `has:attachment`, `from:`, `after:`/`before:` and the rest), targets and daemon run, in a search store of its own (`createSearchStore({ history: false })`), so the list's search, its rows and the recent searches stay as they are. It runs once the typing settles; the daemon runs one search at a time (a newer run retires the older, which ends on a Cancelled frame), so while the list's own search is running the lesson's waits for it, checked again once its targets are built, right before it would start. Like the list's box it reads All (server and vault), so each settled change can reach the server. The operator chips sit under the box; a click adds one to it. Lesson 16 has the Search Filters' fields under the box (`SearchFilterFields`, the panel's own: From (sender), Week, Month, 3 Months, Year, From and To, Has attachments, Starred), applied as they change. The first 10 hits show in a window of their own as the list's rows. **Show more** opens the list's search with the query (16: and the filters) as "/" does: no view open, the box filled in and the hits listed, in the List (the Explorer has no search box) for that search only: the saved List / Explorer choice is never written (`searchInList` on the search store), and Clear brings the Explorer back. The Explorer's own **Search whole mailbox** works the same way (the box shows in the List while it is typed and the search lasts; closing it unused or clearing the search brings the Explorer back). The lesson stays in the reader. A click on a hit opens it in the reader from its own account and folder (`selectEmail` with its location, as Insights opens one), which leaves the lesson as every way out does (`leaveLesson`).
- **Explorer (18).** The person's mailbox in a window with the list toolbar's own Timeline button and List / Explorer switch (`ListModeControls`), and in Explorer the real one (`ExplorerView`, its Browse by, Date detail and path held by the sample: `groupingOverride`, `dateDepthOverride`, `pathOverride`, `sample`). It starts as the person has it and follows the option cards; the sample's own controls change only the sample. List shows the newest rows, Timeline a month header over each month's first. Explorer drills Year, Month and the emails with the path above them and goes back by a step of the path or the back arrow. A row selects itself in the sample and opens nothing. The points say where the controls are in the real list and how to go down and back.
- **Views (19).** The person builds a view in the sample: one of their most frequent senders, Has attachments, a word or Starred, made into the definition "Save view" makes of that search (`viewDefFromSearch`, with the person's tags for `tag:`). A definition that names nothing (a word made only of what a view has no home for: `to:`, `subject:`, `in:`, `-word`, a tag nobody has) would be every message, so Make stays off and a line says what a view can hold. The inbox shows without that mail beside the view's own list (newest rows of each, inert), and the sample's Hide view mail switch puts the mail back and takes it out. **Make this view** creates it for real through the view store (`createView`, which decides the free plan's 3 views of your own, starters excluded); past the limit the lesson says so (`views.limitReached`) with See Premium. Saved says where it is: under Views in the sidebar, or, while the sidebar hides Views (a new install), to pick Show below. Once made, **Hide it from my inbox** turns the real Hide view mail on for it: one more of the views picked to hide (picks are kept while the setting is off), the only one when none was ever picked (no pick hides every view, the starters too), and in an account's or the INBOX's own pick too when one is set. A mailbox with no mail of its own shows the cast and makes nothing. The "Show Views in the sidebar" option stays under the sample.
- **Bookmarks (20).** The person's newest emails as the list's rows, the open one in the reader with the reader's own buttons (`EmailActionBar`, their reader buttons, Bookmark message among them), and short steps above. Bookmark message bookmarks it in a list of the sample's own under the app's rules (`shared/keep.js`: one bookmark per sender, a sender's second email joins its bookmark with a count), drawn by the real dock (`KeepDockView contained`) in a lane at the window's right edge, where the app's dock sits. A bookmark opens its email in the sample reader again, its X takes it away, and Reset sample empties it. The other buttons say that only Bookmark message works here. The real bookmark list (`keepStore`) is never touched.
- **Account groups (22).** The sidebar's own account list (`AccountSections`, `AccountGroupHeader`, `ExpandedAccountRow`) over the person's own accounts beside the Groups page of Settings (`GroupsView`: New group, the name, the icon, the colour swatches and code, the accounts in it, Delete), both over a copy of the person's groups that only the sample changes. The sidebar follows every change, and the group-row style option under it. **Keep these groups** writes to the real settings what the sample changed since it started, and nothing else (a group made in Settings meanwhile, or an account that arrived since, stays as it is), with the store's own actions: deletions first (so a deleted group's name can go to another), then renames through the group workflows (in two passes, each renamed group first to a name no group has, so a chain or a swap of names lands; one whose new name a group made elsewhere took keeps its old name and Keep says so), `createAccountGroup`, `setAccountGroup` for the accounts that moved, `setAccountGroupColor` and `setAccountGroupIcon` for what changed. **Reset sample** puts the person's groups back in the sample. Each group-row option card (three to a row, their samples lined up at the cards' feet) draws that look with the sidebar's own group row (`GroupRowsPreview`: `AccountGroupHeader` in the option's style and `ExpandedAccountRow` under it), over the sample's groups as they are now (the person's own until changed; at most two groups of two accounts), or, with no group yet, an example group ("Work") holding the person's accounts, masked as the sidebar masks. The group rows carry the accent outline, one "Changes here" label for them all; the card is a picture and a click on it picks the option.
- **Warning signs (24).** Made-up emails, one per sign (a dangerous link: text and target differ, `javascript:`, a bare IP; a redirect; an impersonated sender; a sender name like a domain; a Reply-To to another domain; trackers; a clean one), each an Example row with the list's own signs after its sender. A click opens it in a sample reader drawn as the app's: the signs before the subject, each with its own dialog, the sender (and Reply-To) and the body with its flagged links marked as the reader marks them. What each email carries is the scanner's answer written down (`safetyScenarios.js`: the row fields `row_alerts` adds and a `body.scan` answer, its reasons from the daemon's own catalog templates), never a detection of the sample's own. A click on a link goes through the app's rule (`activateEmailLink`) under the person's settings: Ask first shows the real `LinkSafetyModal`, Open it and Open anyway say the app would open it now. No link has an href; nothing opens. Trackers read as blocked (the cleaned body's markers) or loaded as blocking works for the person, and Ask before loading holds the images as the reader does. The lesson's tabs and options stay under it. It asks to be tried: a callout at its top ("Click a sign, a link or an email to see how MailVault reacts.", the accent tint, a pointer-click icon, and under it that the emails are made up and nothing opens); the first email's sign carries the accent ring (pulsing unless motion is reduced) and a small pointer until a sign, a link or a row is clicked; the open email's first flagged link has a "Try clicking this link" pill after it until a link is clicked. A preview shows the callout only.
- **Network activity (25).** The page's own map (`NetworkMap`) over the person's connections of the last 7 days, read once from the daemon's log (`net.activity`, `net.geo`); the page's store and its query are left alone. A country (on the map or in its list) and a purpose narrow the hosts; a host shows its newest connections in the page's words: when, port, what for, sent, received and how it ended. With no history yet the map is empty and a line says it fills as MailVault syncs, sends and checks for updates.

### Tabs
- **One tab element:** the tab bar (`TabBar` in `ui/SettingsTabs.jsx`; `SettingsTabs` is the bar over one `tabpanel`). Every strip of tabs in the app is this bar, desktop and phone: Settings pages, a lesson, Insights, Contacts, Compose's Send later, the phone's contacts, contact picker and notes columns. No surface draws its own `role="tablist"`.
- **Look:** one rounded-full capsule on the hover ground with a 1px hairline and 3px inset; each tab a rounded-full pill, 13.5px/500, `text-muted`; the open tab an accent pill following the theme's palette: the accent mixed 24% into the hover ground (16% into the surface in light), `accent-text` label, a 1px accent ring and a soft accent glow. A hovered tab gets a faint accent wash (12%) and its label lifts to `text`; pressing deepens the wash. Never a grey of the bar's own. A label may carry an icon or a count. Focus is the 2px accent outline inside the pill.
- **Placement:** centred horizontally in its container. A bar wider than its container scrolls sideways from its first tab (the scroller is centred, never its content), keeps the open tab in sight and fades at the side that has more. On a settings page the bar sits pinned at the top on a full-width band of the page ground with a bottom hairline; inside a page (a lesson, Quick actions' surfaces, onboarding) it is not pinned. On the phone each pill is 40px tall.
- **Keys and roles:** `tablist`/`tab` (and `tabpanel` where there is one), roving tabindex, arrows, Home and End. A strip keeps its own tab ids, `aria-controls` and test ids.
- **Called out:** `highlight` puts a 2px accent ring on the bar, pulsing (2s) unless motion is reduced, where it stays a still ring.
- **Not a tab:** a one-of-a-few choice (`SegmentedChoice`) keeps its underlined segments; it chooses a value, it does not switch a view.

### Message rows
- Flex row at fixed height, 16px side padding, `gap-3` (comfortable) or `gap-2` (compact), separated by a bottom hairline.
- **Preview lines** start where the sender and the subject start, in every layout, density and line count: they sit in the text column and never hang out under the checkbox and the custody chip.
- **Unread:** `surface` fill against the `bg` ground, plus heavier weight. No dot, no size change.
- **Selected:** 2px indigo left border with padding compensated to 14px so text does not shift.
- **Hover:** `surface-hover` fill, suppressed while the row is selected.

### Chat bubbles
- 12px corners, `8px 12px` padding, 14px text. **Sent** is a deeper indigo than the accent (`chat-sent-bg`, the same value in both themes) with white text; **received** is `chat-received-bg` with a 1px hairline. The deliberate half-step between the sent bubble and the accent keeps a wall of sent mail from reading as a wall of buttons.

### Custody chip and band — the signature components

The one claim the whole palette exists to make, at three scales.

- **Chip** (`.custody-chip`, rendered by `MessageStateIcon.jsx`): a fixed **20×20** inline-flex box with a 6px radius, tinted by `data-tone` — `local` / `server` / `only-copy` map to the three tints. Inside sits the tone's glyph at 12–14px in the tone's colour, over a 150ms `background-color` transition. Fixed size is not a style choice: it is what lets a state change land inside a virtualized row.
- **Glyph trio:** `Cloud` = on the server, `HardDrive` = in your vault, **`CloudOff`** = your only copy. Gold gets its own shape, not the vault's, so the difference between "safe" and "the last copy in existence" is never carried by hue alone.
- **Backup dot:** a 6px pill overlapping the glyph's corner — filled emerald when a backup drive holds a copy, hollow with a `text-muted` border when the drive is not connected and the answer is unknown.
- **Row wash:** for only-copy only. A 20px chip is not a place to make the loudest claim in the app; the row itself carries it.
- **Band** (`EmailViewer.jsx`, `data-testid="email-custody-band"`): the reading pane opens *under* the claim — a full-width tinted strip with the tone's glyph, the claim in `text` at 12px/500, and the implication in `text-on-tint`. Same words as the chip's tooltip, because both come from `describeMessageState`.
- **Meter** (`.custody-meter`): a 3px pill showing how much of the loaded window is already in the vault. Emerald fill over a track mixed from `server` at 45% — two solid fields, no gradient. It always ships beside its own count text (`"N of M loaded in your vault"`), so the proportion is never colour-only information.
- **Tooltip:** portals to `<body>` (rows clip their overflow), flips above the anchor within 120px of the window bottom, clamps to a 240px max width against both viewport edges, closes on capture-phase scroll, and always carries two lines: the claim and what it implies.

### Primitives (`src/components/ui/`)

Six files own the chrome that used to be copied by hand. Reach for these before writing a `<button>`, a scrim, or a floating panel; a surface that needs something they cannot express is a reason to widen the primitive, not to fork it.

- **`Button`** — `variant` × `size`, plus `icon`, `pill`, `loading`, `fullWidth`. Variants are the families that already existed: `primary` (indigo fill, 14px/600), `secondary` (surface + hairline, the Cancel side of every dialog), `danger`, `subtle`, `accentTint`, `dangerTint`, `ghost` (row and toolbar actions), `link`. Sizes `xs|sm|md|lg` map to the padding steps, and `touch` is the phone's: md's padding at a 44px minimum; `icon` swaps them for square hit-areas. It sets no focus styles — `index.css` already gives every `button:focus-visible` the 2px accent outline. In dev it warns when an `icon` button carries neither `aria-label` nor `title`.
- **`Dialog`** — scrim, panel, `role`/`aria-modal`/`aria-labelledby`, focus trap and Escape (via `useDialogA11y`), entrance motion, and the close button. `size` is `sm|md|lg|xl|full|custom`; `padded` defaults on for the sized dialogs and **off** for `full`/`custom`, which lay themselves out. `dismissable={false}` withholds the backdrop, Escape and the X while an operation is in flight. `portal` renders into `<body>` for a dialog raised from a virtualized row, whose ancestor `transform` would otherwise be its containing block.
- **`Popover` / `MenuItem`** — portal, transparent outside-click catcher, Escape, and the panel itself in two shapes: `menu` (ground ink, 8px, `py-1`) and `panel` (surface ink, 12px, `p-4`). The anchor maths stays with the caller, because a row menu clamping to a viewport edge and a submenu opening beside its parent are genuinely different sums.
- **`ToastShell`** — the fixed card a transient message lives in: position preset, entrance from the edge it is pinned to, `role="status"` (or `alert`), and the surface chrome. `bare` for a toast that draws its own.
- **`SettingsTabs` / `TabBar`**: the app's one tab element (see "Tabs" above): `TabBar` is the bar alone (`tabs` of `{ id, label, tabId?, panelId?, testId? }`, `highlight`), `SettingsTabs` the bar over one panel. Any new strip of tabs uses it.
- **`layers.js`** — the named z-scale, bottom to top: `hud` → `surface` → `popover` → `toast` → `dialog` → `alert` → `tooltip` → `fatal`. The numbers are the ones the app already used; what is new is that they have names and a documented order, so a new overlay is a choice rather than a guess.

### Settings and working dialogs

Settings opens in Regular: Appearance, Mail, Accounts and Backup under General, Accounts and Vault, with Billing and Help pinned below, each page showing only its everyday controls and ending with a "N more in Advanced settings" link. A "Show advanced settings" switch under the menu (saved; on for every install that predates it) restores the full settings, where pages that only Advanced has wear a quiet outline "Advanced" tag. Search always covers every setting; in Regular an Advanced result carries the tag and opens its full page under an accent-tint banner ("Showing an advanced setting you searched for", with Keep advanced on) until another page is picked or Settings closes. The phone has the same split without Backup, and the open Duo shows the menu beside the page. In Advanced, Settings groups destinations under Mail, Vault & privacy, and Support & system. Appearance is a direct destination with Colors, Layout, Reading, and Date & time tabs. Mail preferences contains Behavior, Notifications, and Keyboard shortcuts. Search uses translated setting names and shows the exact destination; selecting a result opens the matching section and moves focus into it. Appearance, Mail preferences, Accounts, and Backup share keyboard-operated tabs. Sections use a centered 920px reading width, 28px page padding, 20px card padding and 24px vertical separation; small windows reduce padding and use native page/account selectors. Controls retain visible labels and clear selected states. Controls align beside their labels at desktop widths and stack in narrow panes; compact theme and palette choices each show a token-based mail sample before selection. Every other Appearance control has a small, immediately updating example directly below it; the control/preview column takes 60% of the desktop form. Examples use fictional mail and never read from or write to live accounts. Inactive Chat preferences label their samples as saved Email layouts. Simple two-way choices use compact segments, and longer choices use native selects. Email colors sit beside the app theme and palette.

Account settings keeps the selected account and its actual connection status above Profile, Connection, and Advanced tabs. Profile contains identity, aliases, and signature; Connection contains credentials and servers; Advanced contains ordering, color, visibility, and removal. A repair action opens Connection, and opening a password editor focuses the input. Short windows allow the identity header to scroll away so the form remains usable.

The workspace sidebar offers three saved layouts independently of folder styling: Stacked shares one scroll region, Split sections reserves up to 35% of the navigation space for accounts and scrolls each list separately, and Account switcher places a searchable account picker above a full-height folder list. Stacked remains the default. Section headings and folder search stay outside the independent lists. Windows below the native 600px minimum can fall back to outer scrolling to keep controls reachable. Accounts always use aligned rows with a name, optional address, and quiet status; Bubbles changes folder presentation only. All mail, Server, and Vault sit in the message list header, right of the folder name and left of Search (the chat view's header in Chat), in every sidebar layout: Server or Vault, picked, takes its custody tint and glyph colour, and a list under 380px shows the glyphs only, the names kept in each button's accessible name. Refresh, Settings, and Collapse share 32px header targets. Focus and support actions share an aligned footer, with version and theme secondary. Connection failures stay next to the affected active account with a specific repair action and a separate Details dialog. Backup and account activation are independent buttons. The account picker contains keyboard focus and shortcuts, offers All Inboxes and Add Account, and restores focus when it closes. Ten or more folders expose Find folder; results show their parent path and retain real server paths and context-menu metadata. Searching never rewrites saved expansion state. Appearance → Layout shows all three structural samples before selection.

Appearance → Layout also offers Backup status location: On avatar (default), End of row, or Hidden, with a live sample. The avatar badge uses a muted check for healthy backups and amber for warnings, and occupies no separate account-name column. End of row retains the green healthy icon. The collapsed rail keeps the badge away from connection status. Placement is saved independently of backup schedules; hiding the icons leaves backups and progress notifications running. Every visible status remains a separate, keyboard-accessible button that opens backup details for its account.

Dialogs share focus containment, Escape behavior and 28–40px icon targets. Long forms and secondary content scroll within the available window. Compose keeps its send controls reachable; the expanded reader occupies the full available window. Destructive controls use `danger-fill` with `danger-hover #b91c1c` under white labels.

### Motion

**Thesis: colour says where your mail lives; motion says when it moved.** A colour that swaps between two frames cannot claim that anything happened — a row that turns emerald mid-sync looks identical to a row that was always emerald. Motion exists here to make custody transfer legible, and for nothing else.

**The duration ladder** (`--mv-*` in `src/styles/index.css`; distance and consequence pick the rung, never habit):

| Token | Value | Use |
|---|---|---|
| `--mv-press` | 90ms | the control moves under the finger |
| `--mv-feedback` | 140ms | something acknowledged you |
| `--mv-state` | 220ms | a value changed in place |
| `--mv-transition` | 320ms | something travelled or resized |
| `--mv-handoff` | 620ms | the one authored moment |

Two curves only: `--mv-ease` (`cubic-bezier(0.16, 1, 0.3, 1)`) for anything that covered distance, and `--mv-ease-state` (`cubic-bezier(0.4, 0, 0.2, 1)`) for tints and fills, which have no distance to express and read as sluggish on an exponential ease.

**The Handoff — the focal moment.** A message becoming yours. The custody chip's tint crossfades, the new glyph lands from `scale(0.55)`, and one light in the landing colour sweeps the row left to right. `useCustodyLanding` sets `data-landed` on the row (and on the reading pane's custody band) for one `--mv-handoff`, and the CSS does the rest. Rows are recycled by the virtualizer, so the hook fires only when the **same scope key** changes tone — a reused row showing a different message has not handed anything over. A bulk archive of 3,000 messages animates the twenty rows in the render window, not 3,000.

**The custody light is not the custody ink.** The sweep uses `--mv-lit-local` / `--mv-lit-server` / `--mv-lit-only-copy` — luminous values that, uniquely in this system, **do not flip with the theme**; only `--mv-landed-strength` does (26% dark, 40% light). Built from `--mail-*-tint` the sweep was invisible (`#0c3f33` over `#0a0a12` is ~1.15:1); built from the light theme's own custody ink it went grey, because any alpha of a dark ink over a near-white ground is a shadow. A tint sits still under a glyph; a light has to be seen crossing a row in half a second and then be gone.

**Continuity.** The reading pane's subject block is keyed by scope key and plays `viewer-swap` (140ms fade, 3px rise) on every message change — thousands of times a session, and interactive on the first frame. The custody meter in the list header grows on `transform: scaleX()`, not `width`: it moves while a bulk archive runs, next to a virtualized list that cannot give up a frame to layout.

**Feedback.** `.press` (90ms, `scale(0.93)`) on the controls that actually move mail. A completed bulk run gets one `op-landed` beat on its mark and turns the panel's edge Vault Emerald — the product's promise being kept, stated once.

**The marketing site** carries the same thesis and one sequence: the hero's custody rule draws itself, Server Blue then Vault Emerald then Only-Copy Gold, while the product arrives beside it. There is **no scroll choreography on any of the 43 pages**, and the hero image never animates opacity — an element painted at opacity 0 is not counted for Largest Contentful Paint, and that screenshot is the page's LCP.

Framer Motion under `<MotionConfig reducedMotion="user">`, used sparingly and always short. Fades 150–200ms; dialogs scale `0.95 → 1` with opacity; trays and panels use `spring, damping 25, stiffness 300`; spinners are 1s linear infinite; the ambient `pulse-soft` is 2s ease-in-out. `@media (prefers-reduced-motion: reduce)` collapses every CSS animation and transition to 0.01ms — **except spinners, which keep turning at 1.5s**, because a frozen spinner reads as a hung operation, which is worse than a slow one. Motion never gates an interaction; a click lands on the first frame.

## Lessons (daily tips)

A lesson is a short note from MailVault, one a day, that teaches one thing and lets the person change it on the spot. It arrives and is kept like a mail (see "Lessons in the inbox"), reads like one in the reader (`NoteChrome`: the Sparkles avatar, "MailVault", "Tip n of 25", the date (a preview has none), a close button) and is drawn by `components/tips/TipMessageView.jsx` from its entry in `src/data/tips.js`. The phone shows the same lessons: `phone` on an entry leaves out what only a computer has, and a `mobile.tips.*` text replaces its `tips.*` one where the phone's words differ (tap, not click).

### Anatomy of a lesson

Top to bottom, always in this order:

1. **Art.** 180px tall, centred (`TipArt`): an animated WebP, and its first frame as a PNG still under `prefers-reduced-motion`. Decorative (`alt=""`).
2. **Title.** The note's subject: a question or a plain promise ("How should your folders look?").
3. **Intro.** One line that says what to do ("Pick one. It changes right away.").
4. **Options.** Full width, one under another (a `columns: 2 | 3` grid only for small pictures such as the app icons; `tabs` when its groups one under another would be a long scroll, as in lessons 5, 6 and 11). Each option is a card: its name, a one-line hint, a check when it is on, and under it a **live sample** drawn by the app's own components (the list's real row, the reader's action bar, the swipe backdrop, the send toast) over the person's own mail. One click applies at once, as Settings would. An option the app would refuse now is off and says why in place of its hint, its sample drawn as it would look.
5. **What changes, highlighted.** In a sample window (`MiniWorkspace`) the accent outline and a small "Changes here" label sit on the part the option changes: the sidebar or folder chips for folders, the conversation rows for replies, the reader for where an email opens, the list for its look, the one row for a swipe or marking read. The reader carries no accent outline unless it is the subject. The outline is inset and the label floats, so neither changes the window's height. **The outline follows the corners it sits in**: 2px inside its part, rounded on every corner (5px), and where its part meets one of the window's rounded corners it takes that curve (7px: the window's 10px less its border and the inset; `FocusRing corners`, e.g. the sidebar's left two). It never meets a rounded edge squarely and is never cut by one.
6. **Reset and More.** Under the options: "{name} is on", **Reset** (puts every setting the lesson touches back to a new install's) and **More like this in Settings** (`settingsAt`, the exact page and section, and the setting it lands on: see "Links to Settings").
7. **Footer.** Under a hairline: **Tomorrow: {next lesson's teaser}** as a link that delivers that lesson now into the lessons' thread, dated at the click, and opens it live in the reader (`lifecycleStore.pickTip(n)`, as a Settings > Help row does; one already there just opens), so clicking through every lesson leaves the whole course in one thread; the last lesson says it is the last one. Then the 1-minute quiz link (the quiz opens in the reader, see "The quiz") and **Stop these tips**.

Lesson 1 (Archive and Vault) has its own explainer; it ends with "Show me my vault" and "Got it".

### The generic explainer

Lessons 15, 16, 20, 21, 23 and 25 change no setting: one explainer body draws them from the registry (`components/tips/LessonExplainer.jsx`), in this order: what the lesson is about (`whatKey`), the keys (`keys`: shortcut actions, each shown as it is bound now, a changed binding too), the operator chips (`chips`: the code as typed and what it means), the points (`points`: a short bold name over one line), a muted note (`noteKey`), the lesson's live sample (`sample`, see "Lesson samples"), a closing line (`extraKey`) and the buttons (`actions`). **Got it** closes the lesson as lesson 1's does; a Settings button opens its page (the `search` and `filters` kinds, which open the list's search and its Search Filters panel, are kept for a lesson without a sample of its own). A preview's buttons do nothing. An option lesson shows the same parts (keys, chips, points, note) between its `whatKey` and its options, and a group may carry warning signs of its own (lesson 24: each a dot in its tone, its name as the email shows it, and what it means); a group with no setting (lesson 24's Sender tab) is only its signs.

### Links to Settings

Every way a lesson opens Settings ("More like this in Settings", an explainer's Settings button, See Premium, a plan) goes through `lessonSettingsRequest` (`settings/settingsManifest.js`). A page Regular cannot show (`needsAdvanced`) opens in Advanced for that visit only, with a line that says these are advanced settings, and Settings is back to Regular when it closes; the saved choice is never written. Someone already in Advanced gets the page as it is.

A link lands on the setting the lesson is about exactly as a Settings search result does, with the same mechanism (`landOnSetting`) and no highlight of its own: the page and section open, the row scrolls to the middle, takes the brief search highlight (`settings-search-target`) and focus goes to its control; a row with none it can take (a free user's automatic-backup switch, off and disabled; a section heading such as lesson 23's Subscriptions) takes focus itself. The target names it by its search label (`labelKey`, a `settingSearchGroups` key on that page and section, e.g. lesson 13's "When an email is deleted" under Mail preferences > Behavior; lessons 19 and 22 land where their options live, Appearance > Sidebar's "Sidebar items" and "Account group rows"). It lands after the Advanced switch and in a Settings window of its own alike. A lesson whose page has no such row (21 Templates, 25 Network activity) opens the page, as a page search result does. A tabbed lesson's link names its first tab's setting.

### Sample rules

- **The person's own mail.** Their accounts, colours and folders, their newest messages in list order, their own row look (density, one or two lines, preview lines) and layout. The fictional cast appears only for a mailbox with nothing to show.
- **Masked as the list masks.** Names, subjects and text go through `Private` and `PartyNames`, so privacy mode hides them in a sample exactly as in the list.
- **Examples claim nothing.** A made-up row is tagged "Example", is inert (lesson 24's open in its sample reader and wear the app's warning signs with their dialogs and tooltips, the owner's exception), carries no uid, no custody chip and no tooltip, and never borrows a name or subject a real row beside it shows.
- **Never invent text for a real message.** A real row shows the text it has (`previewText` or `snippet`, the longest available) and nothing more; a message with no text shows "(no preview)".
- **What a sample does stays in the sample.** It acts on its own copy of the rows: no store action, no daemon call, no server, no compose or window. Only the option's own button sets the setting. The owner's exceptions, and only these: lessons 15 and 16 search the person's mail through the daemon and their **Show more** and a click on a hit reach the app; lesson 19's **Make this view** and **Hide it from my inbox** are real; lesson 22's **Keep these groups** is real; lesson 25 reads the person's connection history from the daemon (a read, nothing written); lesson 24's tracker dialog leads to Settings > Tracking through the lesson's own link (see "Lesson samples"). A sample that plays (buttons, swipes, the send countdown) has **Reset sample**; a looping sample shows its end state under reduced motion.
- **A sample's own controls work in the sample.** Tip 2's Tabs sample shows as many chips as fit whole on the row's one line (it cannot scroll, so a chip that does not fit wraps out of sight and counts under "More folders"). Its "More folders" opens the folder panel the list's `⋯` opens (`FolderPanelBody`, the person's whole folder tree) inside the sample: a folder or a parent's chevron acts there only, there is no New folder, and a click outside, Escape or Close closes it (Escape closes the panel, not the reader). Tip 4's expandable sample folds and unfolds its conversation with the row's chevron, the replies fading back in as the list's do. The rows themselves stay inert (the list's own row would reach real mail on a hover or a right click): the sample's control is its own button over the row's. A row a sample picks (`SampleRow onPick`) takes a click as the pick and nothing else: a double click (a reader window), a right press and the context menu (the quick actions wheel) stop at the row. Tip 6's wheel closes on any click outside it, Escape or an action, as in the list.
- **Live samples are reachable.** A sample a person can use (buttons, swipe, play a sound, Undo) sits outside the option's button and is not hidden from assistive technology; a picture-only sample is `aria-hidden`.

### Tabs

A lesson's tabs (`tabs: true`, each group's `tabKey` its tab) are the app's tab bar (see Components, "Tabs"), centred above the open group, with the keys, roles and panel of every tab bar. Lesson 5 is Light or dark / Color set / App icon ("Your own" in Color set), lesson 6 Buttons / Button colors, lesson 11 Rows / Spacing / Message preview, lesson 13 Keep deleted emails / After a delete, lesson 18 List or Explorer / Date detail, lesson 24 Links / Sender / Trackers / Images.

- **Try them.** A short muted line, centred above the tab bar, invites a person to try each tab (`tips.tryTabs`: "Each tab has more to change. Try them all."). A preview shows it too.
- **The leave question.** A delivered lesson with tabs, open in the reader, tells the lifecycle store whether a tab was switched since it opened (`watchLessonTabs`, `noteLessonTab`). Every way out of it goes through `leaveLesson`: closing the reader, opening another lesson row, an email or a thread (the store's `selectEmail` and `selectThread`, so a click, a key or a notification alike), the quiz link. If no tab was switched and it was never asked before, it asks once, ever (`lessonLeaveAsked`, saved when the question shows): "Leave this lesson? It has more to try in the other tabs." with **Stay** (primary, and what Escape, the backdrop and the X do) and **Leave**, which goes where they were going. From the question on, the tab bar is called out (`highlight`: the accent ring, pulsing unless motion is reduced) and scrolled into view, until a tab is switched. Never asked for a preview (its tabs are inert), the quiz, a lesson without tabs, after a tab was switched, or a second time. Switching folder is not a way out: the lesson stays in the reader. Its own state, not the Settings unsaved-changes guard, which is one slot for a Save/Discard editor.

### Premium options

Any lesson with a Premium option sells Premium in place to a person without it. The option flags decide, nothing else:

- **The flag.** An option that needs Premium says so in the registry: `premium: true` on the option (lesson 12's daily, weekly and hourly schedules, its Off free; lesson 17's attachment search and image text On; lesson 24's Block for trackers).
- **The badge.** For a person without Premium, that option's card carries a small **Premium** badge beside its name (`common.premium`, the Sparkles mark, the accent tint of the "Premium feature" line). Free options carry none.
- **The top line and the plans.** A lesson with at least one Premium option says "Premium feature" at the top of the options (`tips.premiumFeature`). Under the options a person without Premium gets the plans, the same `PremiumOffer` the free note sells with (yearly the best offer, prices from `premiumOffer`), under a line (`premium.plansKey`, else `tips.premiumPlansIntro`); a plan starts the checkout as the note's does (`chooseBillingPlan`, then Billing). The App Store build sells through the store: there the lesson shows no plans but a See Premium button to Billing (in the nudge when the lesson has a `premiumNudgeKey`, under the options otherwise; one either way). A lesson with no Premium option never shows the plans or the top line.
- **Premium users.** No badge on an option, no plans, no nudge.
- **The pending pick.** For a setting Premium gates, a free user can still pick a Premium option: the choice is remembered (`premium: { pendingSetting, pendingKey }` on the lesson, lesson 12's `pendingBackupSchedule`), shown as picked with a line that it starts once Premium is active (no "is on" line), and never switched on early. A setting that keeps a free user's choice and only works with Premium (lesson 17's attachment search, on by default) is its own pending pick. A setting whose store refuses a free user outright (lesson 24's tracker blocking, a lock in Settings) reads as it works now: its Premium option is off for a free user and says why, with the plans under it. When billing reports Premium, by whichever path the profile arrives, the settings store switches the remembered choice on once and clears it, so backups start by themselves after a purchase made from the lesson.

### Lessons in the inbox

A delivered lesson behaves like a mail, not a pinned note. It is drawn in the INBOX and All inboxes list among the mail at the time it came (`components/LifecycleListRows.jsx`, placed by `utils/tipPlacement.js`), in the list's row height and layout, the Sparkles mark where a mail row has its checkbox: bold while unread, plain once read, so it sinks with the mail as new mail comes. It offers its own **Delete** (on hover or focus, and the Delete key on it), and otherwise stays until deleted. It is never one of the list's rows: it is drawn in the slot of the first row not newer than it (as a month header is), so selection, ranges, select-all, keyboard and bulk actions, counts and the read state of mail never reach it. A swipe on it is its own (`components/NoteSwipe.jsx`): it deletes or marks as read, and nothing in it is sent to the daemon as mail. The delivered lessons are one thread, "MailVault onboarding": one row at the newest lesson's time with their count, unfolded as a mail thread is (the chevron in the expandable list's disclosure column, the lessons under it oldest first, indented, each a row that opens its lesson; opening a lesson unfolds it). The reader shows the open lesson alone, with Previous / Next in its header. Search shows none, other folders none; where the list has no time order (grouped by sender, the explorer, an open view, an empty inbox) it is pinned above the list with the notes about Premium, which stay pinned.

### The quiz

"Set it all up now" (a lesson's footer, Settings > Help > Lessons) opens the quiz as an email in the reader, never a dialog: `NoteChrome` like a lesson, titled "Set it all up", from MailVault, with no date (`lifecycleStore.quizOpen`, drawn by `LifecycleMessageView` over whatever was open; Done goes back there, the reader's close puts both away). One question a step: the quiz-intro art, the progress bar, "Question n of 6", the question, its answers as option cards, and under them the lessons' own sample of the answer pointed at or focused (else the one picked), full size as in a lesson, with no scroll region or fixed height of its own: the reader scrolls, as for any email. Every answer's sample is drawn in one place, one shown, so a hover only swaps which shows and Back / Next under it never move. Back and Next (Finish on the last) sit at the bottom under a hairline; each step starts at the top of the reader. Finish applies every answer at once and ends the daily tips (`tipsDone`); the last step is the summary with the quiz-done art, what changed, **Reset all** and **Done**. It is drawn from its own flag, so Finish taking the lesson rows (and the open one) away leaves the summary on screen.

### Copy rules

Plain, short, second person, one idea a sentence. No em dashes. Name things as the app names them (reuse a `settings.*` or `common.*` key where one fits). Every string in all 9 locales (en, de, es, fr, it, ja, ko, pt-BR, zh-Hans), keys under `tips.t{n}.*` (`title`, `teaser`, `intro`, per option `label`/`hint`). The teaser completes "Tomorrow: ..." in lower case.

### Art brief

Pixel art, 1672 x 941 (16:9), the subject inside the middle 1672 x 730 band; animated WebP plus a PNG still of its first frame, in `src/assets/tips/tip-{nn}-{id}.webp` and `-still.png`. One object scene per lesson that shows the idea, never a screenshot. Prepend this style block to every prompt:

> Pixel art illustration, crisp hard-edged pixels, no anti-aliasing, no text, no letters, no logos. Flat near-black background #141018, no gradient. Palette: royal purple metal (#7c4dbe to #a77ad8) with darker purple shading, cream envelopes (#f3e6c8) with a red-brown flap line (#b8403a), orange-gold brass accents (#f0a030), small mint-green check accents (#5fd59a). Server things are a soft blue (#5a8de0), vault things purple, "last copy" things gold (#f5c04a). Chunky readable shapes, centered composition, generous empty space around the subject, same look as a cozy 16-bit game item illustration.

### Approval flow

A lesson ships with `ready: false`. The daemon delivers only the leading run of ready lessons (`TIPS_READY`), so an unready lesson holds back every one after it. The owner reviews each lesson on `docs/tips-review.html` (served by the worktree's vite dev server over a sample mailbox, dark and light, privacy on and off; gitignored, never committed) and approves it; only then does `ready` flip to `true`. All 25 lessons are approved and ready.

### Lessons in Settings

Settings > Help has a **Lessons** card: all 25 lessons as rows (the still art as a small thumbnail, the number, the title). A row delivers that lesson now into the lessons' thread ("MailVault onboarding", All inboxes and the top account's inbox) and opens it in the reader, live; it joins the thread even with the daily lessons stopped, and a lesson already there just opens. Under the rows, the quiz link opens the quiz in the reader, as from a lesson's footer. Under the list: the existing **Reset Onboarding** (replays the tour) and **Start the lessons again**, confirmed inline (never a modal): the daemon's `lifecycle.reset_tips` clears the delivered lesson rows, and the app sets `tipsStartedAt` to now, `tipMessages` on and `tipsDone` off, so lesson 1 arrives tomorrow and one a day after it. Settings the lessons changed are kept. Search finds the card by "lessons".

### How to add a lesson

1. **Registry.** An entry in `src/data/tips.js`: `n`, `id`, `art`, `still`, `titleKey`, `teaserKey`, `introKey`, `settingsAt`, `sample?` (a live sample of its own, see "Lesson samples"), `groups` (each `{ setting, introKey?, tabKey?, columns?, hint?, options }`, each option `{ value, labelKey, hintKey?, preview, premium? }`, `premium: true` on every option that needs Premium), `ready: false`. Optional, above the options: `whatKey` (what the lesson is about), `remind: { n, labelKey }` (a link to an earlier lesson's preview), `premiumNudgeKey` (a gentle Premium line for a free user), `premium: { plansKey, pendingKey, pendingSetting }` (for a setting Premium gates: the plans' line and the remembered choice; the badge and the plans come from the option flags, see "Premium options"), `tabs` and `tryKey` (a "try it" card for samples to play with; a group's `hint` points the first sample at where to start).
2. **Setting.** A `TIP_SETTINGS` entry in `components/tips/tipSettings.js`: `read`, `write` (the store's own setter), `reset` (a new install's value), `refusal(value, ctx)` and `available(ctx)` where the app would refuse or hide it.
3. **Sample.** A `TipPreview` kind: a `MiniWorkspace` with its focus on the part that changes, or a scene in `TipScenes.jsx`. Follow the sample rules above.
4. **Premium.** Flag every option that needs Premium (`premium: true`); the badge, the "Premium feature" line and the plans for a free user follow. If the setting refuses a free user, give the lesson a `premium.pendingSetting` (and the settings store the switch-on when Premium arrives) so the pick waits instead.
5. **Copy.** The `tips.t{n}.*` keys in all 9 locales, no em dashes.
6. **Tests first.** Extend `components/tips/__tests__` (`customizationTips`, `miniWorkspace`) and `components/__tests__/TipMessageView.test.jsx`; see them fail on the build box before writing the code, then pass.
7. **Review.** Check the lesson on the review page with headless Chrome in dark and light, then hand it to the owner, who flips `ready`.

## Do's and Don'ts

### Do:
- **Do** treat every saturated hue as one of the four roles — vault, server, only-copy, live (The Four Roles Rule).
- **Do** route every custody claim through `describeMessageState`, so the chip, the wash, the tooltip and the band can never disagree (The One Claim Rule).
- **Do** require verified server state before rendering gold, and say "not verified yet" when you do not have it (The Proof Rule).
- **Do** let a custody change hand over visibly, keyed on the scope key so a recycled row never animates someone else's message (The Handoff Rule).
- **Do** define a new tinted surface as a **solid** token, and check it against both its surface and `surface-hover` before shipping it (The Solid Tint Rule).
- **Do** check `text-on-tint` on the gold hover row, not on a flat tint — that is the worst case in the system.
- **Do** use `accent-fill` / `danger-fill` under white text and `accent-text` / `danger` for coloured text and icons.
- **Do** give a custody state its own glyph as well as its own colour, so the claim survives colour-blindness and a missing tooltip.
- **Do** build structural depth from the three ink steps plus a 1px `--mail-border` hairline (The No-Shadow Rule).
- **Do** keep body at 14px and labels at 12px, and express emphasis with weight and colour (The 14/12 Rule).
- **Do** hold row height constant across every state change, and keep `truncate` as `overflow: clip` (The Fixed Row Rule).
- **Do** ship both themes together: any new token needs a `[data-theme="light"]` value in the same commit.
- **Do** carry `min-w-0` down every column of the reading pane so hostile mail cannot widen the app.
- **Do** leave `:focus-visible` at a 2px accent outline with 2px offset on every interactive element.

### Don't:
- **Don't** spend emerald, blue or gold on decoration, category colour, or generic status — and don't spend green, orange or red on where a message lives (The Status-Is-Not-Custody Rule).
- **Don't** carry custody in a second field. A store set, a selection field, or a local boolean beside `describeMessageState` is a second claim, and it will contradict the first.
- **Don't** build a custody or status surface out of stacked alpha; the whole point of the tint tokens is that contrast on them is a fixed number.
- **Don't** add a colour to `AVATAR_COLORS` that collides with `--mail-accent`, `--mail-local`, `--mail-server`, `--mail-only-copy`, `--mail-warning` or `--mail-danger` — the identity colour is structural now.
- **Don't** introduce a gradient anywhere, on either surface. There are currently zero, and the retired site gradient is the reason.
- **Don't** add a box-shadow, glow, or `.glass` blur to anything new — the 17 that remain are drift, not precedent.
- **Don't** put white text on `bg-mail-accent`; that is 4.47:1 and `accent-fill` exists for it.
- **Don't** use size for emphasis, or let any prose fall below 11px.
- **Don't** let a custody state change a row's height, wrap, or margin — background, glyph, colour and weight only.
- **Don't** animate anything that delays interaction, or freeze a spinner under reduced motion. Routine transitions stay at or under `--mv-transition` (320ms); `--mv-handoff` (620ms) is the single exception in the system and it belongs to The Handoff — a second thing at that length means one of them is decoration.
- **Don't** put a pill on an action or a rectangle on a piece of state.
- **Don't** import the marketing site's Inter, hero styling, or illustration style into the client — the two surfaces share the indigo and the custody trio, and nothing else.
- **Don't** let a resting window look busy: if three elements are competing for attention, two are wrong.


The email reader gives the subject and sender clear priority. Its action bar is one component on every platform (`EmailActionBar`): the person's own actions in their order, as many as fit on one line, and a More button only when some do not. The color style (Neutral, Action colors, Custom) changes their colors and nothing else. More opens the mail sheet, at the side on a desktop and from the bottom on a phone, whose rows wear the same colors. The person can put any number of spacers and dividers between the actions: a spacer takes the free room, a divider draws a line, and both start a new group in the sheet. Row and selection menus open the same sheet; a right click keeps its menu at the pointer. Move anchors its folder picker to its own button and exposes its expanded state. The message Light/Dark control stays visible. HTML mail retains its own document layout with a single responsive body inset; plain text uses the same palette background and a comfortable line height.

Onboarding appearance has four focused tabs: Colors (theme and palette), Layout (Email/Chat and reading-pane position), Reading (message rows and conversation grouping), and Quick actions (surface style, color treatment, radial pagination, and an optional shared style). A single sample-mail preview stays beside the controls on desktop; Continue and Use recommended settings remain in a consistent footer. Tab changes and Continue preserve preferences. Folder style, pointer behavior, and after-deletion behavior remain in Settings, where the latter has its own result preview. Recommended settings restore List navigation and Follow the pointer. The selected Chat topic fills its sample pane and uses the same conversation as Settings and free-feature examples. Indigo and Graphite use real theme tokens; email backgrounds use the reader’s palette helper. Preview copy and timestamps follow the selected language, and controls that only affect Email are disabled in Chat without discarding their saved values. Sample panes contain their own overflow in narrow windows.
