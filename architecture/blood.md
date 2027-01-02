# The Blood interface

`blood/` holds a second interface for the Mac app, written in the Blood language and drawn without a web view. It is experimental. The same
build carries both; Settings, Appearance has the switch, in both. Everything behind the interface (daemon, vault, settings) is the same.

## One bundle, two programs

- `Contents/MacOS/mailvault` is always what macOS starts. First thing in `main`, `src-tauri/src/interface.rs` reads the choice and, for Blood,
  replaces its own process with `Contents/MacOS/mailvault-blood` (`exec`): no window, lock or daemon exists yet, so there is one Dock icon and never two interfaces.
- The choice is the file `interface` in the app's data folder (`src-core/src/interface.rs`): `blood`, `blood updates` (below), or `blood starting` until Blood has drawn its first picture.
  A start that finds `blood starting` opens today's interface and clears the choice: a Blood that cannot open a window never locks anyone out.
- Mail storage in a chosen folder: MailVault opens its bookmark before it hands over. The access stays with the process, so Blood and its
  daemon have it; neither opens a bookmark itself. Blood cannot make a lasting one (`inherit` allows no such right), so choosing
  a folder that is to stay stays with today's interface.
- Back: Blood clears the choice, ends its daemon, and opens MailVault again (`macparts_reopen`).
- The switch shows only where Blood can run (`program()`): an installed copy, Apple silicon, macOS 15 or newer, not the App Store build, not a portable one.
  Other copies do not contain the program.

## Build and signing

- `scripts/build-blood.sh <app>` fetches the pinned compiler (checked by its SHA-256), builds, and copies the program and its fonts and texts into the bundle.
  `scripts/build-developer-id.sh` calls it before signing.
- The program is signed with `src-tauri/entitlements-blood.plist`, which holds only `app-sandbox` and `inherit`. With the app's full rights it is killed at `exec`.
  It keeps the identifier `com.mailvault.app`, so bookmarks to chosen folders open in both.

## Updates

Only today's interface has the updater (Sparkle). Blood asks the daemon once a day, and when told to, what the update feed offers
(`app.release_offer`). "Update now" writes `blood updates` as the choice and opens MailVault: today's interface starts this once, opens
Sparkle's window, and the start after it is Blood again, also when the window was closed without installing.

## Keeping it in step

- After a change of the daemon's methods or events: `python3 blood/packages/client/names.py .`.
- Blood is the shell of the same daemon: rules stay in the daemon and `src-core`, as for today's interface.
- It reads only files of its own package, so the locales are copied: `npm run blood:words` after a change (`tests/unit/bloodWords.test.js`).
  Palettes and icons: `blood/packages/looks/palettes.py` and `icons.py`.
- `.github/workflows/blood.yml` runs `blood/tools/ci.sh`: tests, and every screen measured against today's interface as it was last read
  (`blood/checker`, `blood/screens/*/today`). Differences that are meant are in `blood/checker/wanted.txt`.
- A screen changed in `src/` does not change Blood by itself. The phone is not built with Blood.

## Limits

Choosing, moving or resetting the vault folder and the backup folder needs a security-scoped bookmark, which a program with inherited
rights cannot make: Blood does not do it, today's interface does. Folders chosen there open in Blood.

Lessons and tips and the 3D focus scenes are not in Blood. A setting or button that can have no effect there is not shown
(`blood/screens/settings/EFFECTS.md`). What each screen lacks is in `blood/screens/*/ROWS.md`.
