# MailVault Local Notes

This file is for local agent guidance and repo-specific working rules. Stable architecture belongs in `architecture.md` and the area files in `architecture/`.

## Read First

- Read `architecture.md` before making structural changes, then the files in its map that your change touches (`architecture/*.md`).
- Treat `README.md` as user-facing product documentation.
- Treat `BUILDING.md` and release scripts as the source for packaging and distribution mechanics, but verify commands against `package.json` before trusting prose docs.

## Current Stack

- Desktop app: Tauri v2 + React + Zustand.
- Daemon: `src-daemon/` sidecar process does the real work (sync, storage, indexing, backup); shared testable logic in `src-core/`.
- Tauri shell: `src-tauri/src/` for windowing, platform integration, and forwarding to the daemon.
- Local storage: Maildir-style `.eml` files plus JSON caches and keychain-backed credentials.
- Second Mac interface (experimental): `blood/`, in the Blood language, chosen in Settings; read `architecture/blood.md` first. After a change in `src/i18n/locales`, run `npm run blood:words`.
- Website: static pages and website API under `website/`, separate from the desktop runtime.

## Architecture Rule: App Is a Shell

- The Tauri app is a thin shell: UI, windows, native dialogs, OS integration, and RPC to the daemon. Nothing else.
- All heavy logic and actions (IMAP/Graph sync, fetch, delete, backup, archive, indexing, import/export, vault and cache writes) live in the daemon, each long-running job on its own thread/worker so it never blocks RPC handling or other jobs.
- New features go straight into the daemon (logic in `src-core/` where testable). Do not add work to `src-tauri` commands; when touching an existing one that does real work, move it to the daemon rather than extending it.
- The daemon reports progress back via events; the app renders state and never computes it.
- Background work never degrades the UI. Selecting, opening, deleting or flagging a message must feel instant while indexing, sync, backup or extraction runs; a lagging click is a defect. Background threads run at background QoS in small units, yield to foreground RPCs, and never hold a lock a foreground read waits on for more than one unit. Progress is a non-blocking chip, never a modal. Details in `architecture/processes.md` (Process and Thread Model).

## Shared UI Between Desktop and Phone

- The phone has no screens of its own: it runs the desktop UI (`src/components/`, `src/ui/`) over a bridge. `src/mobile/` holds plain modules (transport, preferences, device profile, gestures). Never fork a second copy of a desktop component for the phone.
- A feature added on one side lands on the other in the same change (parity). Only the platform shell (sheets, touch targets, safe areas) is phone-only.
- Every Back button carries `data-nav-back`: the phone's back swipe and Android Back press the one on screen (`src/preview/swipeBack.js`; an open mail follows the finger, from anywhere in it, other screens swipe from the edge). `swipeBack.test.js` fails for a shared file whose Back has no marker.
- Layout that differs by device goes through capabilities, never a device name: `src/mobile/duo.js` alone knows the foldable and sets `data-fold`, `data-rail` and the rail and corner sizes on the root. An element that sits elsewhere on a foldable is marked `data-fold-slot` (`rail-top`, `rail-bottom`, `corner`, ...; `src/styles/fold.css`); do not write a device rule for one component. Details in `architecture/mobile.md` (Layout by device).
- The phone runs the desktop UI (`src/preview/phone.js`); every desktop daemon call reaches the phone engine through the bridge registry in `src/preview/transport.js`: `PHONE` (mapped, with its param and reply shaping), `DESKTOP_ONLY`, or `MISSING` (the backlog). `bridgeCoverage.test.js` fails until a new daemon method is placed. Engine handlers reject unknown fields, so map desktop shapes (`mailbox` -> `folder`, wrapped replies) in the entry and pin it in `bridge.test.js`.

## Canonical Commands

- `npm run dev` for web-only development flow.
- `npm run tauri:dev` for the full desktop app in development.
- `npm run tauri:build` for desktop packaging.
- Prefix every local test command with `~/.claude/bin/testq` (except `anyjob`, below) — it queues runs so parallel worktrees of this repo don't fight over ports, the mock IMAP server, and CPU. Each suite gets its own lane, so a different suite in another worktree runs alongside yours and only an identical suite waits; `testq --status` shows the queue.
- Everything that builds or tests on another machine (Rust, e2e, xcodebuild): `~/.claude/bin/anyjob <cmd>` from your worktree. A job names no machine; the queue picks one. **Never** wrap `anyjob` in `testq`: it calls testq itself, and a wrapper puts every worktree back in one lane.
- Platforms come from the command (wdio, swift, xcodebuild mean macOS), or say them: `anyjob --mac|--win|--linux <cmd>`, several allowed. Add `--gui` only when the job needs a real screen (recordings, footage): the mini or the Windows desktop session, never a VM. There is no switch for one machine, and `ANYJOB_PICKED` and `--lane mini-e2e` pin nothing. `TESTQ_NO_MAC=1` keeps a job off Rokas' MacBook.
- A job runs in a fresh clone of your branch (uncommitted and untracked files included) with sccache, and the clone is deleted afterwards. An e2e job has its machine or VM to itself, so the default `tauri-wd` port 4444 is safe. Wrap pipelines as `anyjob bash -c '...'`. **Never** create `~/Repos/mv-*` clones or rsync trees to the mini: each one parked a 20-30G `target/` and filled the disk. A failed job shows its cause and the end of its output on the hub's dashboard.
- `npm run test` for frontend tests (hermetic — no network, no credentials).
- `node scripts/test-changed.mjs [base]` before **every** push to main, and it must pass: nothing else checks main until the nightly CI. It runs only what a change since main can break. Frontend: import graph, changed tests, and every test that reads files from disk. Rust: the changed crates and their dependents, among the crates CI tests. UI: `check:ui`, then the journeys in `tests/ui/cases` that cover a changed file, or all of them for a stylesheet or `src/demo` (`--js` / `--rust` / `--ui` for one side).
- A change to a screen updates its UI tests in the same push: the journey in `tests/ui/cases`, and the audits in `prototypes/desktop/qa` that name its labels or test ids (`grep` them; no graph finds those).
- A red CI run on main is fixed before any new feature. Read the last one first: `gh api 'repos/GraphicMeat/mail-vault-app/actions/workflows/ci.yml/runs?branch=main&per_page=1' --jq '.workflow_runs[0] | .conclusion, .html_url'`. A test that fails now and then is a bug, in the test or in the app: find the cause, never just run it again.
- `npm run test:imap` for the Rust IMAP suites against the mock server in `src-mock-imap`.
- `MAILVAULT_TEST_KEYCHAIN` (debug builds only, `src-core/src/test_keychain.rs`) replaces the OS keychain for the app and the daemon: `memory` is an empty one per process, a file path is a JSON object of entry name to secret that both share and you can fill in beforehand, `real` is the OS keychain. Unit-test builds use `memory` unless told otherwise, so `cargo test` raises no keychain prompt. Open keychain entries only through `open_entry` (daemon) and `keyring_entry` (app).
- Run Vitest on the Node CI uses (24) or 22, not 26: there `localStorage` is undefined and about 190 tests fail. Check `node --version`: Homebrew's `node@24` can be an alias of the newest one.
- `npm run test:integration` for the JS integration suite against the mock IMAP server (hermetic; replaced the old live-provider suite).
- `npm run test:dmg` for the post-build smoke test of the signed macOS bundle.
- `npm run test:e2e` for end-to-end coverage.
- `node scripts/qa-app.mjs start` runs the built debug app (`npm run build:e2e`) on mock IMAP, SMTP, Graph and JMAP servers with an isolated home, for hand or scripted QA; `deliver`, `fault` and `drop` change the mocks while it runs, `start --no-app` runs only the mocks for a simulator build, `stop` ends what it started. `wdio run` reaps the same binaries by name, so stop it first.
- `bash scripts/bump-version.sh <patch|minor|major>` for version bumps.
- CI on main runs once a night (21:17 UTC, `ci.yml` schedule), and only when a tested path changed since the last scheduled or manual run; pushes to main do not trigger it, PRs do. Run it now with `gh workflow run ci.yml --ref main` (`-f force=true` skips the change gate), then `node scripts/ci-watch.mjs [sha]` to watch the run that covers a commit; never watch a run id by hand.

## Repo Conventions

- `app.html` is the desktop window entry point.
- Root `package.json` uses `"type": "module"`; Node scripts using `require()` should use `.cjs`.
- `CLAUDE.md`, `architecture.md` and `architecture/` are tracked so every worktree gets them.
- Update `architecture.md` or the area file that covers it when architectural boundaries or core data flow change. No file over 60 KB (`tests/unit/docsMatchTree.test.js`): split by topic and add it to the map.
- Do not store secrets, account credentials, provider hostnames, or signing identities in local guidance docs.

## Product and UX Rules

- Prefer resilient behavior over noisy failures.
- Retry transient network and credential operations where appropriate before surfacing errors.
- Avoid writes that can overwrite richer local state with partial state.
- Keep feature parity in mind when changing email indicators, threading metadata, or message detail affordances across multiple views.

## Platform File Access Rules

- Sandboxed macOS builds cannot rely on raw file paths for user-selected external locations. Access is lost after restart unless persisted as a security-scoped bookmark.
- Any feature that persists access to user-chosen files or folders must go through native Rust access management: `external_location.rs` slots, used today by the vault, the backup location and every export destination (attachment and view downloads, via `export_folder.rs`). A new export gets its folder the same way: bookmark in a slot, shell resolves and holds access for the job, daemon writes, shell releases.
- Long-lived file access is a Rust/platform-integration concern. Frontend code must not bypass native authorization or treat a raw path string as proof of access.
- Linux Snap confinement may block writes to paths outside the snap's permitted directories. Always validate actual write access rather than assuming a path is writable.

## Release and Website Rules

- `CHANGELOG.md` is for app changes, not website-only edits.
- New changelog entries belong under `## [Unreleased]`.
- Release from a tag, no release branch: test the release commit, then `git tag vX.Y.Z` and push the tag. That builds a draft release (`release.yml`; again by hand: `gh workflow run release.yml --ref vX.Y.Z`), which Rokas or you with his OK publish. Minor and major are tagged on main. A patch is cut on a detached checkout of the latest tag and takes only the named fixes; only its tag is pushed, then its version and changelog section are carried to main, which the website deploys from. GitHub's `release` environment allows `v*` tags once and for all: nothing to add per release.
- Use the bump-version script for releases instead of hand-editing version files.
- Website copy that only becomes true with the next release (a feature on main, not yet shipped) goes in `website/release-pending.json`, with its translations; `bump-version.sh` applies it in the release commit. A Premium feature not yet released gets `releasedAfter: '<current version>'` in `src/data/premiumFeatures.js`, so the pricing catalog adds it at release.
- Keep root `index.html` in sync with `website/index.html` when homepage content changes.
- If a change affects product messaging or discoverability, consider whether `README.md`, `website/index.html`, and `website/faq.html` should also be updated.

### Website media accessibility and versions

- Every image needs an `alt` attribute; describe meaningful content. Decorative logos beside an existing accessible brand name may keep `alt=""`. Every video needs a descriptive `aria-label`.
- Every MailVault screenshot, clip, and poster needs a descriptive accessible name followed by its version label, plus `data-mailvault-version`, `data-mailvault-version-kind`, and a visible version tag (a native `title` tooltip is the minimum). Preserve surrounding layout and captions.
- Record evidence in `website/media-versions.json`. A `capture` version identifies the actual recorded app build. If historical capture provenance is unavailable, only an explicit visual/capability review permits a `reviewed` tag, spelled `Reviewed for MailVault version X.X.X`. Never infer capture version from today's package version or an asset import date.
- Keep version suffixes and numbers invariant in translations; preserve the translated description and locale-specific asset URLs. Apply tags to English sources with `node scripts/website-media-policy.mjs --write`, then extract/build translations and synchronize root `index.html`. The command reports unresolved assets and exits nonzero until each has evidence.
- Check the tagging rules with `~/.claude/bin/testq node --test scripts/website-media-policy.check.mjs`; use its exported `validateMedia` to validate source and generated HTML after applying tags.

### Website crawl files (every page added, removed, renamed, or amended)

- `website/sitemap.xml` is generated: run `cd website && node i18n/i18n.mjs build` and commit the result. Never hand-edit it. `noindex` pages are left out automatically; English-only pages to index go in `SITEMAP_EXTRA` in `i18n.mjs`.
- `website/llms.txt` is hand-kept: add the page if it is a product, help, or comparison page, and fix any listed URL, price, platform, or Premium claim the change touched. `seo.test.js` checks every link resolves.
- `website/robots.txt` stays `Allow: /` plus the `Sitemap:` line. Check it whenever a new top-level section or a path that must stay private appears; never block AI or search crawlers without asking Rokas.
- Every page carries the Meatlytics tag exactly like its siblings (`<script defer src="/gm.js?…" data-site="mailvault" data-tag="…">`, copy it from a neighbouring page); `english-acquisition.test.js` checks it. New trackable CTAs follow the existing `data-acquisition-*` attributes.
- Structured data (JSON-LD) claims such as platforms, features, and prices must match the page they sit on. `softwareVersion` and `datePublished` belong to the release tooling.
- A page served at arbitrary URLs (the 404 page) uses root-absolute URLs only, and is `noindex` with no canonical.
- Missing URLs return a real 404 through the Caddy 404 step in `deploy/mailvault-standup.sh` (the root half of the deploy; root reinstalls it on the box after every change, and the deploy stops until then); a new locale needs its `404.html` and a place in that step's locale list (a test enforces both).

## Maintenance Standard

Update this file only for stable repo-specific guidance. Do not turn it back into a dump of implementation details, hardcoded secrets, or rapidly changing internals.
