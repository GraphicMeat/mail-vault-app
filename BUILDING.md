# Building MailVault Desktop App

This guide explains how to build MailVault as a native desktop application using Tauri.

## Prerequisites

### 1. Install Rust
```bash
# macOS/Linux
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh

# Restart terminal or run:
source $HOME/.cargo/env
```

### 2. Install macOS Dependencies
```bash
# Xcode Command Line Tools
xcode-select --install
```

### 3. Install Node.js Dependencies
```bash
cd mail-client
npm install
```

## Development

Run the app in development mode:

```bash
# Full desktop app
npm run tauri:dev

# Frontend only (web preview at http://localhost:5173/app.html)
npm run dev
```

The app starts the Rust daemon, which handles IMAP, SMTP and OAuth2. There is no Node.js sidecar.

## Building for Production

### Generate App Icons

First, create a 512x512 PNG icon, then generate all sizes:

```bash
npm run tauri:icon path/to/your-icon.png
```

### Build the App

```bash
# Build for current platform
npm run tauri:build
```

This will:
1. Cargo-build the `mailvault-daemon` sidecar and copy it into `src-tauri/binaries/`
2. Build the React frontend with Vite
3. Compile the Rust Tauri process and package everything into a native app

### Output Locations

- **macOS**: `src-tauri/target/release/bundle/`
  - `macos/MailVault.app` - Application bundle
  - `dmg/MailVault_1.0.0_*.dmg` - Disk image for distribution

## Build Troubleshooting

### "daemon sidecar not found" error
Make sure to run the daemon build first:
```bash
npm run build:daemon
```

### Rust compilation errors
Update Rust:
```bash
rustup update
```

## Distribution

### Developer ID Distribution (Outside App Store)

For distributing the app outside the Mac App Store with notarization:

#### Prerequisites
1. Apple Developer Program membership ($99/year)
2. "Developer ID Application" certificate
3. "Developer ID Installer" certificate (for pkg)
4. App-specific password for notarization

#### Setup Notarization Credentials
```bash
# Create app-specific password at https://appleid.apple.com
# Then store credentials:
xcrun notarytool store-credentials "notarytool-profile" \
  --apple-id "your@email.com" \
  --team-id "YOUR_TEAM_ID" \
  --password "your-app-specific-password"
```

#### Build & Sign
```bash
npm run build:release
# or
./scripts/build-developer-id.sh
```

This will:
1. Build the app
2. Sign with Developer ID certificate
3. Create signed DMG
4. Notarize with Apple
5. Staple the notarization ticket

### App Store Distribution

For submitting to the Mac App Store:

#### Prerequisites
1. Apple Developer Program membership ($99/year)
2. "Apple Distribution" certificate
3. "Mac Installer Distribution" certificate
4. Mac App Store provisioning profile (downloaded + installed under `~/Library/MobileDevice/Provisioning Profiles/`)
5. App record in App Store Connect with bundle id `com.mailvault.app`
6. **Subscriptions** `com.mailvault.app.premium.monthly` and `.yearly` in App Store Connect (group MailVault Premium), the ones the iPhone app sells: one app record holds both platforms.

#### How a MAS build differs from Developer ID

| | Developer ID | Mac App Store |
|---|---|---|
| Cargo features | `default` (includes `sparkle`) | `--no-default-features --features custom-protocol,appstore` |
| Sparkle auto-updater | Bundled (`Sparkle.framework`) | Removed; updates ship through the App Store |
| Selling Premium | The website (Stripe) | The App Store: `src-tauri-mobile/native/ios/Sources/Store.swift` and its Mac bridge, compiled by `src-tauri/build.rs` |
| Frontend flag | `VITE_MV_APPSTORE` unset | `VITE_MV_APPSTORE=1` (hides Sparkle UI; Settings > Billing shows the store's plans) |
| Entitlements | `entitlements.plist` (sandbox + Sparkle XPC) | `entitlements-appstore.plist` (sandbox only) |
| Oldest macOS | 11 | 13 (StoreKit 2 with its app receipt) |
| Output | `.dmg` + `.app` | `.pkg` (installer-signed) |
| Tauri overlay | none | `--config src-tauri/tauri.appstore.conf.json` |

The conditional code lives in `src-tauri/src/mac_store.rs` (the way between StoreKit and the daemon, which asks the billing server and keeps the answer: `src-daemon/src/handlers/premium.rs`) and `src-tauri/src/main.rs` (Sparkle plugin + menu item gated on `feature = "sparkle"`).

#### Build for App Store
```bash
npm run build:appstore
# or directly
./scripts/build-appstore.sh
```

This will:
1. Read the appstore overlay (`tauri.appstore.conf.json`) — drops Sparkle.framework and the `dmg` target
2. Build with `--no-default-features --features custom-protocol,appstore` and `VITE_MV_APPSTORE=1`
3. Sign the daemon binary and any frameworks with the Apple Distribution cert and the app-store entitlements
4. Embed the provisioning profile
5. Sign the main bundle and create a `productbuild`-signed `.pkg`
6. Run local sandbox validation checks

#### CI

The `Release (App Store)` workflow (`.github/workflows/release-appstore.yml`) ships the iPhone app, the Mac app or both. Run it on the version's tag (pushing a tag starts nothing here, and there is no release branch): `gh workflow run release-appstore.yml --ref vX.Y.Z -f platform=iphone -f upload=true`. Without `upload` it only builds and signs, and the file is a run artifact. `submit=true` also sends the build to App Review with the notes in `store/apple/<locale>/release_notes.txt`; after approval a person presses Release in App Store Connect. The first version of an app has to be submitted there by hand, with its screenshots and subscriptions. `build=1` re-sends a Mac version Apple refused; the iPhone build needs nothing, its number is the date and time.

| Secret | Purpose |
|---|---|
| `APPLE_TEAM_ID` | 10-char team identifier |
| `ASC_API_KEY_P8`, `ASC_KEY_ID`, `ASC_ISSUER_ID` | App Store Connect API key, Admin role: signs the iPhone app, makes the Mac profile, uploads |
| `APPLE_DISTRIBUTION_CERT`, `APPLE_DISTRIBUTION_CERT_PASSWORD` | Apple Distribution cert (.p12 base64), Mac only |
| `APPLE_INSTALLER_CERT`, `APPLE_INSTALLER_CERT_PASSWORD` | Mac Installer Distribution cert (.p12 base64), Mac only |

Generate `.p12` exports from Keychain Access → My Certificates → right-click → Export. Use `base64 -i cert.p12 | pbcopy` to encode for GitHub Secrets.

#### Known gotchas

- **Bundle id collision**. The MAS build keeps `com.mailvault.app` for keychain compatibility with the Developer ID build — installing both side-by-side on the same Mac will cause keychain prompts.


### Windows nightly (by hand)

`gh workflow run nightly-windows.yml --ref main` builds and signs `main` for Windows and replaces the installer on the `nightly-windows` prerelease. It has no schedule and no update feed: an installed copy updates to the next stable release.

### iPhone nightly (TestFlight)

`.github/workflows/nightly-testflight.yml` builds `main` once a night when it changed (when GitHub has no free Mac, `scripts/nightly-retry.sh` starts it again, up to 12 tries; the macOS nightly does the same), and by hand with `gh workflow run nightly-testflight.yml --ref main` (`-f upload=false` builds and signs only). It needs the app record for `com.mailvault.app` in App Store Connect and these secrets: `APPLE_TEAM_ID`, `ASC_API_KEY_P8`, `ASC_KEY_ID`, `ASC_ISSUER_ID` (a key with the Admin role; Apple signs in its cloud, so there is no certificate to store) and the Google OAuth client. It builds with the newest released Xcode on GitHub's `xcode-27` image: the iPhone Duo gives its whole screen only to apps built with the iOS 27.1 SDK or later, and `scripts/mobile-release.sh` refuses an older one. The build carries the next patch version, and its build number is the UTC date and time (`YYYYMMDDHHMM`), as in every iPhone build. Once a version is on sale, Apple refuses nightlies of it until the bump reaches `main`.

### Unsigned Builds (Development Only)

For local testing without signing:
```bash
npm run tauri:build
```

To run unsigned apps:
```bash
# Right-click the app > Open > Click "Open" in dialog
# Or allow apps from anywhere (not recommended):
sudo spctl --master-disable
```

## Browser demo

The website includes a browser-only demo of the real React client. Build it
into the static site and serve `website/` with any static server:

```sh
npm ci --ignore-scripts
npm run build:demo
npm run capture:demo-preview
npm run update:demo-preview
node website/i18n/i18n.mjs build
python3 -m http.server 4174 --directory website
```

Then open [http://127.0.0.1:4174/demo/](http://127.0.0.1:4174/demo/). It covers
the inbox, threaded chat, Explorer, Insights, compose, search, archive/delete,
attachments, snapshots, account-scoped folders, and all Settings pages using
300 fictional seeded messages, with 100 messages in each of the three sample
accounts and a 75-message primary Inbox spread across months and years, including
long conversations and HTML newsletters. Reset restores the initial mailbox and
settings.

The demo runs entirely in the visitor's browser. It does not contact an IMAP
server, send mail, collect credentials, open native dialogs, run Rust, or
perform billing and OAuth actions. Mailbox changes, drafts, and settings are
stored in a dedicated IndexedDB workspace with a fixed seven-day expiry and a
5 MB limit. Expired workspaces reset when the demo opens or resumes. If browser
storage is unavailable, the demo continues in memory and explains the limitation.
Exports download sample files in the browser, while import buttons use a
canned sample and arbitrary file import and native filesystem access are
unavailable. The generated bundle is written to
`website/demo/` and rebuilt by the website deployment workflow.

The homepage hero button and preview image open the demo separately; the homepage
loads only a responsive preview image, with no demo JavaScript or iframe.
Localized pages pass an explicit app language, such as `/demo/?lang=de` or
`/demo/?lang=pt-BR`. The demo header, tour, and explanations support the app's
nine languages. Fictional sample email bodies remain in English.

The website release builds the demo from the shared React app, captures fresh
light/dark WebP previews, then regenerates the localized pages. Run the capture
locally after `build:demo` with `npm run capture:demo-preview` and
`npm run update:demo-preview` (requires Chrome and `cwebp`; WebdriverIO provisions
an isolated driver), then `node website/i18n/i18n.mjs build`. Content-hashed demo assets
receive a seven-day HTTP cache policy; HTML revalidates on navigation. Old
assets are retained through an additional grace period for open demo tabs.
New native commands still need a demo adapter and a regression test when added
to the shared app.

## Screenshots

Documentation screenshots come from a scripted demo mailbox captured from the
real app on a HiDPI Mac, in light and dark. This README shows the website set
in `website/screenshots/` directly, so a reshoot updates both. The homepage demo preview is captured from the browser
build during website releases, as described above:

```sh
scripts/screenshots/prepare-build.sh
npm run build && cargo build -p mailvault --features webdriver
npx wdio run wdio.screenshots.conf.js
```

## Architecture

```
┌─────────────────────────────────────────┐
│           Tauri Application             │
├─────────────────────────────────────────┤
│  ┌─────────────────────────────────┐    │
│  │     React Frontend (WebView)    │    │
│  │  - UI Components                │    │
│  │  - Local State (Zustand)        │    │
│  │  - IndexedDB for local storage  │    │
│  └─────────────────────────────────┘    │
│                  │                       │
│                  │ tauri::invoke()       │
│                  ▼                       │
│  ┌─────────────────────────────────┐    │
│  │   Rust Tauri Process (shell)    │    │
│  │  - Windows, menus, dialogs      │    │
│  │  - Folder access, forwarding    │    │
│  │  - StoreKit (MAS builds)        │    │
│  └─────────────────────────────────┘    │
│                  │                       │
│                  │ Socket / pipe JSON-RPC│
│                  ▼                       │
│  ┌─────────────────────────────────┐    │
│  │  mailvault-daemon (Rust sidecar)│    │
│  │  - IMAP, SMTP, Graph, JMAP      │    │
│  │  - OAuth2 + loopback callback   │    │
│  │  - Maildir I/O, search, backup  │    │
│  │  - Background sync              │    │
│  └─────────────────────────────────┘    │
└──────────────────│───────────────────────┘
                   │
                   ▼
           ┌──────────────┐
           │ Email Server │
           │ (IMAP/SMTP)  │
           └──────────────┘
```

The shell does no mail work: the daemon owns the network, the vault and every long job. See `architecture.md`.

## Platform-Specific Notes

### macOS
- Minimum supported version: macOS 11 (Big Sur) — set by `minimumSystemVersion` in `src-tauri/tauri.conf.json`, which is what macOS enforces
- Universal binary (Intel + Apple Silicon) can be built with:
  ```bash
  npm run tauri:build -- --target universal-apple-darwin
  ```

### Windows
- Target triple: `x86_64-pc-windows-msvc`.
- The daemon sidecar must be named `mailvault-daemon-x86_64-pc-windows-msvc.exe` in `src-tauri/binaries/` — Tauri appends the target triple to the `externalBin` name itself.
- Bundle target is `nsis` (see `tauri.conf.json`'s `bundle.targets`).
- Releases build and sign the installer in `.github/workflows/build-windows.yml` (Azure signing through `scripts/windows-sign-setup.ps1`; `certificateThumbprint` stays `null` in `tauri.conf.json`). CI tests only the `mailvault-render` crate on Windows.
- A vault written on macOS or Linux uses `:` in its `.eml` filenames (colon is valid on those filesystems) and **cannot be opened on Windows at all**, where `:` is an illegal filename character. Copying a vault across is a one-way trip from Windows to unix, never the other way.
- Cross-compiling from macOS to check Windows compiles (proves compilation only, nothing about runtime behavior):
  ```bash
  brew install llvm
  cargo install cargo-xwin
  rustup target add x86_64-pc-windows-msvc
  cargo xwin check --target x86_64-pc-windows-msvc -p mailvault-core -p mailvault-daemon -p mailvault
  ```
  All three crates check green today. The `mailvault` (Tauri) crate's build
  script looks for the sidecar at
  `src-tauri/binaries/mailvault-daemon-x86_64-pc-windows-msvc.exe` (that
  directory is gitignored) — build it first with
  `cargo xwin build --target x86_64-pc-windows-msvc -p mailvault-daemon` and
  copy the resulting `.exe` there, or the app crate's check fails looking for
  a file that doesn't exist rather than on anything in our code. This proves
  the code compiles for the target and nothing more: no linking of the app
  binary (`check` skips that), no execution, no proof the daemon or app runs.
- **Schema-regeneration trap.** A Windows-target `cargo build` of the
  `mailvault` crate rewrites tracked files under `src-tauri/gen/schemas/`:
  `desktop-schema.json` is regenerated from the Windows feature set and loses
  every Sparkle permission (Sparkle is macOS-only), `acl-manifests.json`
  changes, and an untracked `windows-schema.json` appears. Committing any of
  that breaks the macOS build's ACL. `cargo xwin check` does not trigger this
  — every `check` run for this document left `git status --short` clean —
  but `build` does. After **every** Windows build, before staging anything:
  ```bash
  git checkout -- src-tauri/gen/schemas/
  rm -f src-tauri/gen/schemas/windows-schema.json
  ```
  Confirm `git status --short` is clean before committing. Never
  `git add -A` in this repo.

#### Windows smoke-test checklist (for a VM, later)

Nothing below has been run. This is the outstanding work once a Windows
machine or VM exists — the checklist a future maintainer works through, not a
report of results:

1. App launches; window appears; no WebView2 prompt loop.
2. Daemon spawns; `\\.\pipe\mailvault-<user>` exists; the Helper card in
   Settings reads healthy.
3. Second app launch focuses the first, does not start a second daemon.
4. Add an IMAP account; password lands in Credential Manager
   (`cmdkey /list`).
5. Sync a folder; `.eml` files appear with `;2,` names (not `:2,` — Windows
   gets the semicolon separator); no path errors in `daemon.log`.
6. Open a message, search for a word in it, star it, delete it, undo.
7. Backup to an external folder.
8. Quit the app; daemon exits; the named pipe disappears.
9. Relaunch; account, mail and search index are all still there.

### Linux
- Releases ship a `.deb` (`.github/workflows/release.yml`) and the Snap (`.github/workflows/build-snap.yml`), each for x86_64 and aarch64.
- Needs the webkit2gtk 4.1 development libraries.

## Billing server: phone store purchases

`website/api/store-billing.js` verifies App Store and Google Play receipts for the
phone app and takes the store webhooks. Its settings live only in the server's
environment, never in the repo:

- `APPLE_IAP_ENV`: the main App Store environment, `Production` (default) or `Sandbox`.
  Any other value makes the verify routes answer 503 `not_configured` (a server fault, so
  phones keep their cached Premium), never a refusal.
- `APPLE_IAP_ALLOW_SANDBOX`: a `Production` server also accepts Sandbox receipts unless this
  is `0`. Leave it unset in production: App Review and TestFlight buy in Sandbox against the
  shipped server, so refusing Sandbox fails review. The row records the environment, so
  Sandbox rows can be left out of any revenue view. TestFlight testers get Premium free.
- `GOOGLE_PLAY_ALLOW_TEST`: Play license-tester purchases (Play's review and the test
  tracks) are accepted unless this is `0`; they are recorded with environment `Test`.
- `GOOGLE_PLAY_SA_JSON`: the Play Developer API service account key (the JSON itself,
  or a path to the file).
- `GOOGLE_RTDN_AUDIENCE`: the audience set on the Pub/Sub push subscription.
- `GOOGLE_RTDN_SA_EMAIL`: the service account the push subscription signs as.

Endpoints: `POST /api/billing/store/{apple,google}/verify`,
`POST /api/billing/store/apple/notifications` (App Store Server Notifications v2 URL)
and `POST /api/billing/store/google/rtdn` (Pub/Sub push endpoint, with OIDC
authentication on). The Apple root is the bundled `website/api/apple-root-ca-g3.pem`,
pinned by its SHA-256 fingerprint.

## Website CSS

`website/assets/tailwind.css` is compiled from `website/src/tailwind.css` — the
marketing site no longer loads the Tailwind CDN compiler at runtime. Rebuild it
after changing any class in `website/**/*.html`:

```
npm run build:website-css
```

The deploy workflow rebuilds it before rsync, so a stale commit can't reach
production. When the stylesheet changes, bump the `?v=` on the
`<link rel="stylesheet" href="/assets/tailwind.css?v=N">` in the pages so
Cloudflare serves the new file.
