# MailVault's interface in Blood

The same MailVault, drawn by [Blood](https://github.com/anomalyco/blood) instead of a web page. Experimental. It ships inside
MailVault.app and is chosen in Settings, Appearance; how the two change places is in `architecture/blood.md`.

It works with the daemon MailVault has and changes mail as MailVault does, with the same questions before something is
deleted. `--read-only` turns every change off and says so; `--made-up FILE` shows made-up mail and changes nothing.

## Build and test

Blood 0.0.28, from this folder:

    blood pkg lock && blood check && blood test
    blood build mailvault.main -o mailvault && ./mailvault --made-up checker/data/answers.json

- `tools/ci.sh out`: everything CI runs, with the comparison against today's interface (`.github/workflows/blood.yml`).
- `tools/actions.mjs`: presses the real actions against a real daemon and mock servers.
- `scripts/build-blood.sh <MailVault.app>` (from the repo's root) puts it into a built app; `scripts/build-developer-id.sh` calls it.
- `tools/mac-app.sh`, `tools/app-here.sh`: a Mac app of its own, for trying without MailVault's interface.
- After a change in `src/i18n/locales`: `npm run blood:words` (`tests/unit/bloodWords.test.js` fails until then).

`app/` is the program, `screens/` its nine screens, `packages/` the parts they share, `samples/` one window with every part,
`checker/` the comparison. The fonts are Instrument Sans (SIL OFL) and a subset of Lucide (ISC).

`packages/macparts` holds the only native code: the Mac parts Blood lacks. The app uses it to keep the
window buttons where MailVault has them.
`packages/macparts/system.m` opens files, lists their programs, takes mail links, reads and sets the mail app and the login
item, changes the Dock's icon and ejects drives. Its tests never let it change anything.
`packages/macparts/checks/lights_check.m` checks the buttons on a Mac (the command is in its first line). `edges_check.m` beside it checks dragging a window's edges.
