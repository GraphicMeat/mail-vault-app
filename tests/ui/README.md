# MailVault UI coverage

The desktop and phone apps use `src/App.jsx` and the shared mail components in `src/ui/mail`. Production starts in `src/main.jsx` or `src/preview/phone.js`. The latter is the mobile app entry despite the directory name. Use the actual Vite builds to verify shipping code. The separate device gallery supplies fictional accounts and simulated services.

## Run locally

Use Node 24, as in CI. From the repository root, install once and run the checks.

```sh
npm ci --ignore-scripts
npx playwright install chromium
npm run check:ui
npm run test:ui
```

With the repository's local test queue, prefix the test command with `~/.claude/bin/testq`. Set `JOBS=2` to match browser concurrency in CI. The tests use disposable profiles. They do not require provider credentials.

| Command | What it verifies |
| --- | --- |
| `npm run check:ui` | Registry entries, mobile decisions, test definitions, structural controls, guard failure cases and the modules included in all four Vite builds |
| `npm run ui:sync` | Creates incomplete cases for missing links. Exits with an error until each case is implemented |
| `node tests/ui/run.mjs --journeys-only` | Builds the shared preview and exercises the additional cases on all five layouts |
| `node tests/ui/run.mjs --journeys-only --only=a.json,b.json` | The same for the named cases; `node scripts/test-changed.mjs --ui` picks those a change can break |
| `node tests/ui/run.mjs --audit=system` | One catalog audit alone (`appearance`, `preferences`, `accounts`, `system`, `features`), as CI runs them side by side |
| `npm run test:ui` | Runs the gate, desktop and phone entry tests, additional cases and all four catalog suites |

The full run prints a report directory under `prototypes/desktop/.cache/reports/`. CI runs the parts side by side, each uploaded as `ui-part-<name>`, and uploads the merged report as `ui-coverage` (the journeys are in `ui-part-journeys`). Serve that specific folder to follow the interactive links, replacing RUN with the printed name.

```sh
node node_modules/vite/bin/vite.js preview --config prototypes/desktop/vite.config.mjs --outDir "$PWD/prototypes/desktop/.cache/reports/RUN" --host 127.0.0.1
```

Open `Checks.html` for the matrix, `Mobile.html` for the reviewed platform exceptions, `Checks.csv` for individual results and `Journeys.json` for the extra cases. A bare journey run only produces the latter. An interrupted or failed run may contain partial results.

## Add a feature or control

1. Put shared UI in the common app tree. Register a new feature in [featureParity.js](../../src/mobile/featureParity.js), or a settings entry and its phone decision in [settingsManifest.js](../../src/components/settings/settingsManifest.js). Keep the desktop destination, phone destination and search index in agreement. For a genuinely unsupported platform, document the reason and test the absence or fallback. Review shell-only modules in [check-aria-sharing.mjs](../../scripts/check-aria-sharing.mjs).
2. Add the next stable catalog ID to the relevant [audit CSV](../../prototypes/desktop/audit), its route in [catalog.js](../../prototypes/desktop/catalog.js) and an interaction in the relevant [QA suite](../../prototypes/desktop/qa). Preserve existing IDs. Every catalog ID needs exactly one result per layout. Missing, duplicate, unexpected, partial and failed results block the run. Desktop-only settings also require an explicit entry in [mobileComparison.js](../../prototypes/desktop/mobileComparison.js) and a check of the actual control on the mobile screen.
3. Run `npm run ui:sync`. Review the generated files in [cases](./cases). You can combine related keys under one case's `covers` when the same journey exercises them. Keep one owner per key. A change to a previously linked control prints its new signature. Update the journey first, then its signature. The command preserves existing files and never records a passing result. CI attaches missing skeletons as `ui-cases-for-review`.
4. Provide a desktop and mobile route, interactions and an expected effect. A route is the query string without `?` or `device`. Prefer stable test IDs and a changed value, visible result, count or confirmation. For settings, also reload and check the saved value in the catalog suite. Opening a page alone does not demonstrate a setting. Add a production entry test for native integration or environment-dependent behavior.
5. Run both the focused tests and `npm run test:ui`. A PR that touches the app, tests, demo or build wiring runs the UI job. Protected branch rules are managed separately in GitHub.

The [search history case](./cases/search-history.json) shows a field value assertion. The [focus case](./cases/focus-session.json) uses `only` for the layouts where opening the drawer is necessary. A step may click, check, uncheck, fill, press or select. An expectation may check visible, hidden, text, value, checked, unchecked or a named attribute. Every layout must retain at least one interaction.

## Read the evidence

- The catalog runs on desktop, iPhone, iPad, Duo folded and Duo open. A passed browser case demonstrates the described behavior with sample data. Simulated marks a mocked service or device outcome. Unavailable records a reviewed omission. The mobile index filter separately identifies settings absent from production search, including some available in simulation.
- [Desktop](../e2e/desktop-workspace.mjs), [phone storage](../e2e/phone-storage.mjs) and [phone navigation](../e2e/phone-sidebar.mjs) exercise production entrypoints with a disposable IPC boundary. The last also covers Duo rotation. Native permissions, live mail, vendor choosers, background delivery, signed builds and hardware still need device tests.
- [baseline.json](./baseline.json) records the reviewed starting inventory. The parser compares interactive JSX, event declarations, labels and module identities. It cannot infer behavior inside unchanged callbacks, every item created from runtime data, every CSS state or every branch. Keep data-driven actions in the feature or settings registry. Do not regenerate the baseline to clear a failing gate. Retire a deleted key only alongside its replacement or removal and matching test changes.
- Coverage of every registered layout and scenario measures the matrix. It does not measure source statement, branch or pixel coverage. A test failure requires investigation. Automatic generation repairs missing test structure and deliberately leaves expected behavior to a reviewer.
