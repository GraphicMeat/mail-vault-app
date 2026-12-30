# MailVault Architecture

This document describes the stable architecture of the codebase and the design rules that should guide future changes. It is intentionally higher level than implementation notes in code.

## Goals

- Keep email data local and portable.
- The Tauri app is a thin shell; all heavy logic and actions run in the daemon, off the UI process, on their own threads.
- Keep the React layer focused on presentation, state coordination, and user workflow.
- Preserve feature parity across providers and views wherever practical.
- Prefer changes that improve resilience without obscuring control flow.

## System Overview

MailVault is a desktop application built from three runtime pieces: a React frontend, a thin Tauri v2 shell, and a Rust daemon sidecar that does the work.

- `src/`: React UI, Zustand stores, hooks, and browser-side service adapters.
- `src-tauri/src/`: the shell. Windows, native dialogs, OS integration, external-location authorization, spawning the daemon, and forwarding requests to it.
- `src-daemon/`: the daemon. Sync, fetch, send, delete, backup, archive, indexing, import/export, vault and cache writes.
- `src-core/`: shared Rust logic used by the daemon (and, during migration, the shell). Testable logic lives here.
- `src-mobile-engine/` and `src-tauri-mobile/`: the mobile app's in-process engine and its thin Tauri shell (see [Mobile](architecture/mobile.md)).
- `website/`: marketing site and website API, kept separate from the desktop runtime.

The app is not a web app wrapped in Tauri, and the Tauri process is not the backend. Work happens in the daemon; the shell exists so the UI has a native window and a channel to the daemon.

Mail work has left the shell. One leftover does work of its own there: GitHub star verification (`src-tauri/src/github.rs`) makes its HTTPS requests in the app process. Do not extend it there; it moves to the daemon when it is next touched.

## Map

This file is the overview. Each area has its own file; read the ones your change touches. A code comment or a sentence that names a section ("Reads come from the database", "Known Gaps") means that heading or bold lead-in: find it with `grep -rn "<name>" architecture.md architecture/`. "Above" and "below" may point into a sibling file of the same area.

| Area | Covers |
|---|---|
| [Shared core](architecture/shared-core.md) | Rules both apps share, in `src-core/` and `src/shared/` |
| [Compose](architecture/compose.md) | Local drafts, compose recovery, read-only compose checks |
| [Bulk operations and identity](architecture/bulk-and-identity.md) | Bulk jobs, header batch and row identity, external mirror paths |
| [Frontend](architecture/frontend.md) | Shared UI, atomic design, import layers, message actions, delete confirmation, notifications, privacy mode, export |
| [Blitz renderer](architecture/blitz.md) | The alternative email body renderer, dark mode, parity, vendored engine |
| [Tauri shell](architecture/shell.md) | Windows, folder access, bookmark forwarders, leases, `mvrender` |
| [Daemon](architecture/daemon.md) | Module layout, method and event registries, aliases, learned rules, body scan, verdicts, fonts, lifecycle messages, lessons, AI, OpenPGP, S/MIME, auto tags, account transfer, phone setup |
| [Daemon: accounts and transports](architecture/daemon-accounts.md) | Account and credential routes, account removal, OAuth tokens, keychain and connectivity gates, Graph, JMAP |
| [Daemon: sync](architecture/daemon-sync.md) | Probe, folder list, refresh, pipeline focus, unread counts, download modes, whole-message reads |
| [Daemon: send, snooze, follow-up](architecture/daemon-send.md) | Compose send, scheduled send, saved copy moves, snooze, reminders |
| [Daemon: delete](architecture/daemon-delete.md) | Deleted-mail bin, delete core, delete queue, undo, Archive & delete jobs |
| [Daemon: vault jobs](architecture/daemon-storage.md) | Backup drive, attachment saves, MBOX, Outlook and Thunderbird import, folder move, message store, format conversion |
| [Records archive](architecture/records-archive.md) | Log, seal, retention, lock, password and export of an account that keeps records in its backup folder |
| [Mobile](architecture/mobile.md) | What ships on the phone, crates, seam, layout by device, shell, native plugin, builds |
| [Mobile: mail features](architecture/mobile-mail.md) | Actions, body, viewer, search, compose, outbox, tags, fields, views, archive, bin, AI |
| [Mobile: accounts, sign-in, Premium](architecture/mobile-accounts.md) | Graph, JMAP, OAuth, refused passwords, store purchases, entitlement, store verification server |
| [Mobile: background work](architecture/mobile-background.md) | Sync workers, background fetch, notifications, offline, downloads, live mail |
| [Processes and threads](architecture/processes.md) | Backup scheduling and lifecycle, process and thread model |
| [Storage](architecture/storage.md) | Message formats, where state lives, storage tiers, transfer accounting, Network Activity |
| [Metadata](architecture/metadata.md) | Tags, custom fields, saved views, contacts |
| [Data flow and performance](architecture/data-flow.md) | Request paths, cache reads and writes, Mailbox Explorer, Mail Insights, caching rules |
| [Known gaps](architecture/known-gaps.md) | Open boundary issues; read before touching the areas it names |

### Website

The website is a separate surface area.

- Desktop app changes should not automatically force website changes.
- Website SEO, navigation, and generated changelog behavior belong to website-specific docs and scripts, not core application architecture.
- **One help center.** `/docs.html`, `/faq.html` and `/blog.html` expose the same topic, question, guide and article directory. Existing article URLs and FAQ question anchors remain stable. `scripts/build-help-center.mjs` adds the shared topic sidebar, article contents, search entry point, screenshot links and related workflow demonstration to the authoritative English HTML. It preserves article bodies and JSON-LD; the directory itself carries no FAQ answer schema. `website/assets/help-center.css` uses the MailVault site palette in both themes and the Graphic Meat documentation structure: a sticky topic rail, readable article measure and task tables. On phones, topics collapse into a native disclosure. The topic rail and page footer show the package version and a localized review date; advance the explicit review date in the generator only after a documentation review. Rebuild the help center before extracting translations, then build localized pages and `scripts/build-search-index.mjs`; search covers the full text of all documentation, FAQ answers and articles in the selected language.
- **Documentation media.** Capture new application screenshots and videos on the Mac mini through the shared `testq`/`minijob` queue, using only seeded fictional mailboxes. Never photograph a developer's real mailbox or substitute a browser mockup. `scripts/footage/help-media.sh` captures localized app workflows in one build; `publish-help-media.py` verifies the build, language, assertions and frames before producing `website/assets/help-media/<locale>/` and `website/help-media.json`. Screenshots, video frames and posters carry a visible footer such as **MailVault version 2.20.0 en**; use the actual captured version and each recording's website locale (`en`, `de`, `fr`, `es`, `it`, `ja`, `ko`, `zh`, `pt-br`). Image alt text and video accessible names end with the same exact version/language phrase and begin with a meaningful localized description. Captions and adjacent transcripts describe the actual localized recording. The localizer routes images, posters, videos and caption tracks together; a translated description over English application pixels is not a localized capture. Older assets retain their evidenced capture/review version in `media-versions.json`; never relabel them as newly captured.
- **Screenshot lightboxes.** Every meaningful help screenshot links to its full-size image and opens a native dialog when scripting is available. Preserve the direct-image link when scripting is disabled, as well as descriptive alt text, Escape and close controls, backdrop dismissal and focus return. `help-center.js` manages those behaviors, independently of media playback. Videos use native controls, load on demand, and do not autoplay.

## Core Data Model

The app is organized around a few durable concepts:

- Account: credentials, provider metadata, transport choice, and account-specific settings.
- Mailbox: server folder plus local cache metadata.
- Email header: list-level representation for loading, sorting, filtering, and threading.
- Email body: full parsed message content, loaded on demand or cached ahead of time.
- Local archive: the vault's message files, Maildir `.eml` files or JMAP records over content-addressed blobs, used for portability and offline access.

The message store (`message_store.rs`) is the source of truth for locally saved email content, in Maildir or JMAP format per vault. The SQLite stores and in-memory state are performance layers, not the canonical archive format.

## State Management Guidelines

Use Zustand stores for durable app state shared across screens and workflows.

- Put long-lived state and cache coordination in stores. Multi-step async orchestration lives in `src/services/workflows/` and reaches the store as bound actions (see Import layers).
- Put component-local concerns in React component state.
- Put reusable side-effect orchestration in hooks.
- Put integration wrappers in `src/services/`.

Avoid:

- Duplicating the same source of truth across multiple stores.
- Hiding critical state transitions in deeply nested components.
- Mixing transport calls directly into presentational components.

In the desktop app Settings opens only in a window of its own (`useDetachedSettings` `open`, `settingsOpensInWindow`): a second request brings that window forward and sends it `settings-window-navigate` when it names a page. It opens at the `settingsWindowSize` setting, which `SettingsWindow` writes when a resize settles; `app_windows.rs` `aux_frame` holds it to the 720x420 floor and the primary screen. The in-page copy below remains for the website demo (no windows) and for WebDriver specs, which opt into the window with `window.__SETTINGS_IN_WINDOW__`. In-page Settings lifetime is owned by `useSettingsWindow`: closed, open, or minimized. Generic open actions resume the same session; an explicit page/account/section link creates a new navigation request. Minimized Settings keeps its component tree and scroll containers mounted inside an inert dialog, while releasing focus trapping and pausing page-level keyboard listeners. Closing ends that session. This is transient UI state, not persisted account or preference data.

## Reliability Rules

Mail flows are networked and failure-prone. Design for partial failure.

- Retry transient transport and keychain failures when appropriate.
- Preserve local data on failure; never trade correctness for convenience.
- Prefer degraded operation over hard failure where the user can still make progress.
- Avoid destructive writes that can silently drop existing local state.
- Treat account switching, offline mode, and provider-specific limitations as first-class scenarios.

## Provider Strategy

Provider-specific behavior should be isolated behind transport or configuration boundaries.

- General UI should work across providers.
- Special-case Microsoft Graph, OAuth provider quirks, and server capability differences in transport and service layers.
- JMAP rides the existing `imap_*` RPC surface through one interception point (`handlers::jmap_bridge::intercept`), so the frontend, the sync engine's callers and the cache keep one shape across IMAP and JMAP. Provider branching is `uses_jmap()` / `isJmapAccount` at the boundary (the bridge, the send path, the engine's id-based arms, discovery), never inside general UI. A new IMAP-session-opening path must branch on `uses_jmap()` first; `ImapPool` refuses a JMAP account with `E_JMAP_NOT_IMAP` as the net under a missed branch.
- In Rust the provider is one decision: `ImapConfig::transport()` answers `Transport::{Imap, Graph, Jmap}`, a JMAP session URL first, then the Graph OAuth transport, else IMAP. A three-way branch is a `match` on it. Only `src-core/src/imap/mod.rs` compares `oauth2_transport` with `"graph"`; `module_layers.rs` in `src-core/tests/` and `src-daemon/tests/` fails on a raw compare elsewhere. `uses_jmap()` and `uses_graph()` remain for single guards.
- Do not leak provider-specific branching into many unrelated components.

If a provider needs custom behavior, add it in the narrowest layer that can fully own it.

## Threading and View Consistency

Threading, sender metadata, and message indicators affect many views. When changing them:

- Keep list, thread, chat, and detail views semantically aligned.
- Prefer shared parsing and derivation utilities over view-specific reimplementation.
- Document intentional differences explicitly rather than letting them drift.

## File and Module Placement

Use these defaults:

- `src/components/`: rendering and interaction.
- `src/hooks/`: reusable UI-side orchestration.
- `src/stores/`: app state and the actions over it. A store never imports a workflow (see Import layers).
- `src/services/`: external integration and domain helpers.
- `src/services/workflows/`: multi-step flows over the stores and services (activate an account, load mail, mutate messages). Bound to the store actions by `bindStoreActions.js`.
- `src/utils/`: pure helpers with minimal side effects.
- `src-tauri/src/`: shell code only: windows, platform integration, authorization, daemon forwarding.
- `src-daemon/`: daemon RPC handlers, workers, and job scheduling.
- `src-core/`: shared transport, storage, and domain logic. Put testable Rust here. Modules are layered, low to high: storage is `fsx`/`paths`, then the format modules (`maildir`, `jmap_store`, `vault_eml`), then `message_store` as the one facade, then `search_index` and `vault_registry`; protocol is the `app_db` tables, `imap`, `smtp` and the plain-data leaves they share (`disk_listing`, `vault_dir`, `bulk_types`, `recipient_split`, `imap/origin`, `clock`, `js_value`, `fsx`, `sqlite_meta`), then `jmap` and `abd` (`ImapConfig::jmap_auth` is defined in `jmap/types.rs`, the job's `Caps` in `imap/abd_cmds.rs`), then `bulk_worker`, `compose_prep`, `aliases`; domain has `people` below `custody` (people's tables live in custody.db but read its `meta` table through `sqlite_meta`) and `learned_rules` below `learning`. The JMAP-aware generation repair is `message_store::repair_generation` (demote records, then `maildir::repair_generation` on files). `src-core/tests/module_layers.rs` lists the lower-to-higher references that are forbidden; a type or helper two layers need goes into a leaf, not into the higher module. Mutual pairs still open: `vault_files` -> `message_store`, `bulk` <-> `bulk_worker`, `app_db::drafts` <-> `drafts`, `dns` <-> `jmap`. The app settings store's document key is `settings_doc::STORE` (pinned to the Zustand persist name and version by `src/stores/__tests__/settingsStoreRustKey.test.js`); no other Rust file spells it.
- `src-mobile-engine/`: mobile engine logic and its tests. `src-tauri-mobile/src/`: mobile shell forwarding only. `src-tauri-mobile/native/`: the shell's native plugin (open, share, links out) and its path and URL checks.
- `src/mobile/`: the mobile frontend; it reaches the engine only through `src/mobile/transport.js`.
- `src-mock-imap/`: test-only crate. A scriptable IMAP server used by the Rust suites. Not shipped (`publish = false`, never a runtime dependency).
- The Blitz renderer is one removable module in four layers: `src/features/blitz/` (frontend), `src-render/` (the `mailvault-render` crate, linked only into the daemon and run only in its render worker process), `src-daemon/src/blitz/` (supervisor, `render.*` routes, image fetch) and `src-tauri/src/blitz_tiles.rs` (the `mvrender` scheme). Do not import the module from anywhere but `main.jsx`. To remove it:
  1. Delete the four layers.
  2. Delete the `import './features/blitz'` line in `src/main.jsx`.
  3. Delete the lines marked `# blitz-render` in the workspace `Cargo.toml` and `src-daemon/Cargo.toml` (the `src-render` member, the `blitz-dom`, `string_cache` and `anyrender_vello_cpu` entries of `[patch.crates-io]`, the optional `mailvault-render` dependency, the `blitz-render` and `blitz-gpu` features and their place in `default`), and in `src-tauri/Cargo.toml` the `blitz-render` entry in `default`, the feature and its comment.
  4. Delete what exists only for the module: `tests/e2e/connected-blitz-reader.test.js`, `tests/e2e/connected-blitz-interactions.test.js`, `tests/e2e/connected-blitz-surfaces.test.js`, `tests/e2e/connected-blitz-preview.test.js`, `tests/e2e/connected-blitz-perf.test.js` and `tests/e2e/blitzSurfaceShots.js` (their helper), `tests/e2e/connected-blitz-parity.test.js` (the interactions, surfaces, preview and perf specs are kept out of the `connected-ci` suite by `exclude` entries in `wdio.conf.js`, which may stay, and run by `wdio.blitz.conf.js`, which goes with them; the reader and parity specs have no exclude entry, so deleting them needs no `wdio.conf.js` edit; `src-render/tools/run-surfaces.sh` and `surfaces-job.sh` go with `src-render/`), `tests/fixtures/blitz-corpus/`, `scripts/check-blitz-removal.sh`, the notices in `public/licenses/rust/` (`blitz.txt`, `stylo-mpl-2.0.txt`, `vello.txt`, `wgpu.txt`, `darkreader-mit.txt`), the CI jobs `render-crate` and `blitz-removable` and the `src-render/**` and `scripts/check-blitz-removal.sh` entries in both `paths` filters of `.github/workflows/ci.yml`. `src/features/__tests__/blitzBoundary.test.js` passes with the module gone and may stay. Reword `netActivity.notShown.webContent` in every locale so it no longer mentions the Rust renderer, delete `src/i18n/__tests__/netActivityWebContent.test.js` with it, and drop the two assertions that name the Rust renderer (`The Rust renderer fetches remote images itself...` and `With either renderer, the Google Fonts...`) from `src/components/settings/__tests__/NetworkActivity.test.jsx` (they pin that copy and fail once the key is reworded).
  5. Let cargo rewrite `Cargo.lock`.

  Everything else the module touches compiles out or degrades when the module is gone, and may stay: the registry `src/components/email/bodyRendererRegistry.jsx`, the `useAltBodyRenderer` seams in `EmailViewer.jsx`, `ThreadView.jsx`, `ChatBubbleView.jsx`, `FullViewEmailModal.jsx`, `OriginalFrame.jsx` and `EmailPreviewFrame.jsx`, the `surface`, `palette` and payload plumbing in `OriginalMessageWindow.jsx` and `renderSocialCard.js`, the `rasterize` and `compositeBodies` lookups in `renderMessageToCanvas.js` and `captureAppWindow.js`, the `core:window:allow-set-title` line in `src-tauri/capabilities/default.json`, the `blitzMailbox` fixture of `tests/e2e/mockImap.js` and its `MV_BLITZ_FIXTURE` gate in `wdio.conf.js` (only `wdio.blitz.conf.js` sets it), `BodyRendererSettingsSlot` in `AppearanceSettings.jsx`, the `emailRenderer` field in `settingsStore.js`, the shared `src/utils/emailLinkActivation.js` and `src/utils/foldDetection.js`, `altBodyQuote` in `src/utils/replySelection.js`, the `render.*` names in `DAEMON_OWNED` (`src/services/transport.js`), the "email images" purpose in `NetworkActivity.jsx`, the `blitz.*` catalog keys in the locale files, the `mvrender:` and `http://mvrender.localhost` entries in the CSP `img-src` of `src-tauri/tauri.conf.json`, the fontconfig packages in the `imap-mock` CI job, and the `blitz-render` cfg lines in `src-daemon/src/{main,server,search_index}.rs` and `src-tauri/src/main.rs`.

  `scripts/check-blitz-removal.sh` automates steps 1 to 3 and the e2e, wdio-conf and corpus part of step 4 on a scratch copy and checks what is left. It is not exactly this recipe: it leaves the rest of step 4, step 5 and the cfg lines alone (it proves they compile out), and it runs `cargo check --all-targets` and a vitest subset, not a full build or test run.

Before adding a new module, prefer extending an existing boundary if it keeps ownership clearer. Create a new top-level service or store only when it introduces a distinct responsibility.

## Change Guidelines

When making architectural changes:

- Prefer one clear owner for each business rule.
- Keep data contracts explicit between frontend and Rust.
- Avoid "temporary" parallel code paths unless there is a defined removal plan.
- Update docs when the architecture or core boundaries change, not for every small implementation tweak.

Good reasons to update this file or an area file:

- New subsystem or transport layer.
- State ownership changes across stores/services.
- Storage format or cache model changes.
- New cross-cutting reliability or provider rules.

Bad reasons to update them:

- Renaming helpers.
- Tuning constants.
- Minor UI layout details.
- Adding one more command to an existing subsystem.

## Verification Expectations

Non-trivial changes should be verified at the layer they affect.

- Frontend state and pure logic: unit tests.
- Rust transport or storage behavior: Rust tests where practical, in `src-core/` (CI does not run `cargo test` on the `src-tauri` crate).
- IMAP client behavior, including server misbehavior: the mock server in `src-mock-imap`. Server quirks that caused a shipped bug (spliced keepalives, unparseable ESEARCH, truncated UID lists, stalled APPEND) belong here as a fault scenario, not as a live test — they cannot be reproduced on demand against a real provider.
- Cross-layer user flows: integration or end-to-end coverage when the risk justifies it.
- JS integration (`tests/integration/`, `npm run test:integration`): a second IMAP client drives the mock server. Hermetic, no live provider.

Architectural work is complete only when the new boundary is understandable and testable.
