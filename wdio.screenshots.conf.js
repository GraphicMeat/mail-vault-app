/**
 * Marketing screenshot run — not a test suite.
 *
 * Boots the real app against three mock IMAP accounts holding the demo mailbox
 * (`scripts/screenshots/demoData.js`), then drives it through every screen the
 * README and the website show and captures the native window each time.
 *
 *   npx wdio run wdio.screenshots.conf.js
 *
 * SHOTS_SPEC=contacts runs only the Contacts spec (scripts/screenshots/contacts-shots.js).
 *
 * Needs a HiDPI display attached to whatever machine runs it, or the captures
 * come out at 1x. See scripts/screenshots/capture.js.
 */

import { resolve, join } from 'path';
import { mkdtempSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { spawn, execFileSync } from 'child_process';
import { writeFileSync } from 'fs';
import {
  buildMockServer,
  startMockImap,
  mockAccount,
  seedAccounts,
  appDataDir,
  MOCK_PASSWORD,
} from './tests/e2e/mockImap.js';
import { demoScenarios, groupScenarios } from './scripts/screenshots/demoData.js';
import { appCode } from './scripts/screenshots/locales.js';
import { NEW_INSTALL_SIDEBAR_HIDDEN } from './src/utils/sidebarCustomize.js';
import { PREMIUM_BILLING_PROFILE } from './scripts/screenshots/premiumSeed.js';
import { writeCorpus } from './scripts/screenshots/search50kCorpus.mjs';
import { withContactsCc } from './scripts/screenshots/contactsSeed.js';

// SHOTS_LOCALE is a website directory name (`de`, `pt-br`, `zh`). It picks the
// app language, the demo mailbox and the output directory together — one knob,
// so the three can never disagree.
const LOCALE_DIR = process.env.SHOTS_LOCALE || 'en';
const APP_LOCALE = appCode(LOCALE_DIR);

// SHOTS_ONBOARDING=1 photographs the first-run tour instead of the app: no
// mailbox is seeded and `onboardingComplete` stays false, so the tour renders
// all three steps rather than the language-only replay someone with an account gets.
const ONBOARDING = process.env.SHOTS_ONBOARDING === '1';

// SHOTS_THEME picks light or dark. The website serves both, so a full reshoot
// runs every locale twice; dark keeps the existing paths and light writes a
// `light/` subdirectory (scripts/screenshots/capture.js).
const THEME = process.env.SHOTS_THEME === 'light' ? 'light' : 'dark';

// SHOTS_SEARCH50K=1 runs the two 50,000-message search shots instead: the same
// demo accounts, plus a vault of 50,000 messages seeded before the app boots
// (scripts/screenshots/search50kCorpus.mjs). SHOTS_CORPUS_DIR points at a
// pre-built corpus that is APFS-cloned in; without it the corpus is written here.
const SEARCH50K = process.env.SHOTS_SEARCH50K === '1';

// SHOTS_SPEC=contacts runs the Contacts spec alone, on a mailbox where one
// message has recipients to show (scripts/screenshots/contactsSeed.js).
const CONTACTS = process.env.SHOTS_SPEC === 'contacts';

// SHOTS_GROUPS=1 swaps the mailbox for the account-groups demo: seven accounts
// in three sidebar groups (Private, Work, Testing), the groups seeded with their
// colours and emoji. shots.js then runs its groups set instead of the main one.
const GROUPS = process.env.SHOTS_GROUPS === '1';
const GROUP_DEMO = GROUPS ? groupScenarios(APP_LOCALE) : null;

const { DEMO_ACCOUNTS } = GROUPS ? { DEMO_ACCOUNTS: GROUP_DEMO.GROUP_ACCOUNTS } : demoScenarios(APP_LOCALE);

const appBinary = process.env.TAURI_APP_BINARY
  || resolve(import.meta.dirname, 'target/debug/mailvault');

const dataDir = process.env.SHOTS_DATA_DIR || mkdtempSync(join(tmpdir(), 'mailvault-shots-'));

// The E2E suite is single-tenant on tauri-wd/4444 and its onPrepare runs
// `pkill -x tauri-wd`. A screenshot run must not be collateral damage of one,
// nor cause one: own driver binary, own port, and no pkill of shared names.
const driverBin = process.env.SHOTS_TAURI_WD || 'tauri-wd-shots';
const driverPort = Number(process.env.SHOTS_PORT || 4466);

let tauriWd;
let mockServers = [];

/**
 * Front-end settings live in a Tauri-written JSON file, not localStorage
 * (src/stores/safeStorage.js — WKWebView's localStorage throws under the App
 * Sandbox). Seeding it is the only way to start a run with a mailbox that
 * photographs well: a 350px list pane truncates every subject to "Invoic…".
 *
 * `accounts` (the mock accounts this run already created) lets the migration
 * fixture below point at real, resolvable email addresses instead of a made
 * up pair `MigrationSettings` could never look up.
 */
function seedFrontendSettings(accounts) {
  const path = join(appDataDir(dataDir), 'frontend-settings.json');
  writeFileSync(path, JSON.stringify({
    'mailvault-settings': {
      // The groups set is shot on a NEW install's sidebar (tabs, compact, no
      // bottom bar, extra shortcuts hidden). Seeding the store's own version
      // skips the v19 -> v20 migration, which would hand a pre-v20 blob the old
      // sidebar; the sidebar keys below are then simply left out of the seed.
      version: GROUPS ? 22 : 5,
      state: {
        listPaneSize: 470,
        onboardingComplete: !ONBOARDING,
        searchIndexReindexOffer: false,
        sidebarCollapsed: false,
        // The tracker panel derives its whole "found" summary from this map;
        // without it the shot is a working feature reporting that it has never
        // found anything.
        trackerAlerts: {
          'demo-html-200@primecut.studio': { count: 1, vendors: ['Mailchimp'] },
          'demo-206@primecut.studio': { count: 2, vendors: ['SendGrid', 'HubSpot'] },
          'demo-321@primecut.studio': { count: 1, vendors: ['Mailchimp'] },
        },
        // `src/main.jsx` applies the persisted language before first paint, so
        // seeding it here IS "run the app in German" — no handle to drive, no
        // catalog to swap after boot, nothing for the first shot to race.
        language: APP_LOCALE,
        // The appearance the marketing set is shot in. Every one of these is a
        // non-default, so leaving one out silently reverts that surface to the
        // store default and only the rendered PNG shows it.
        viewStyle: 'list',            // Mail view: Email (not Chat)
        layoutMode: 'three-column',   // Reading pane: Beside the list
        ...(GROUPS ? {
          // New-install defaults for everything else the version skip leaves
          // unmigrated: daily tips off (no lesson rows). Settings stays in
          // Advanced, as the v19 migration leaves every older seed: the Groups
          // tab of Settings > Accounts is Advanced only.
          tipMessages: false,
          settingsAdvanced: true,
        } : {
          sidebarAccounts: 'list', sidebarFolders: 'shared', // Sidebar: account list, folders below
          sidebarDensity: 'compact',    // Sidebar density: Compact
          // SHOTS_SIDEBAR=quiet: the sidebar a NEW install starts with (folders as tabs, no bottom
          // bar, extra shortcuts hidden), with Views kept on because the views articles open one.
          ...(process.env.SHOTS_SIDEBAR === 'quiet' ? {
            sidebarFolders: 'tabs',
            sidebarFooter: false,
            sidebarHidden: { ...NEW_INSTALL_SIDEBAR_HIDDEN, views: false },
          } : {}),
          sidebarBackupStatusLocation: 'avatar', // Backup status: On avatar
        }),
        emailListStyle: 'compact',    // Message rows: Two lines
        threadMode: 'expandable',     // Conversations: Expandable
        // Without this the run photographs the upsell card instead of the
        // feature: hasPremiumAccess() reads the persisted profile, and a
        // packaged build cannot use the dev override.
        billingProfile: PREMIUM_BILLING_PROFILE,
        // An unlocked premium screen is usually an empty one — seed what each
        // screen needs to look like a working feature instead of a blank panel.
        //
        // Auto-cleanup rules (Storage tab), in the shape StorageSettings.jsx
        // saves: account/folder/age/unit/action.
        //
        // `enabled: true` used to be safe only because cleanupEngine.js read a
        // different shape and no rule ever fired. That bug is fixed (1f2ca123),
        // so the safety now has to be real: the oldest message demoData.js
        // builds is `daysAgo: 8`, and these thresholds are 30 days and 90 days,
        // so nothing in the demo mailbox is ever stale and the engine returns
        // before it touches a mailbox. Keep any threshold well past the demo
        // range if you change these, or a capture run will archive and delete
        // its own fixtures.
        //
        // The seeded `version` above must also stay at the store's current
        // persist version — a lower one runs the v4 -> v5 migration over this
        // fixture, which disarms both rules and paints a warning into the shot.
        cleanupRules: [
          { id: '11111111-1111-4111-8111-111111111111', account: 'all', folder: 'INBOX', age: 30, unit: 'days', action: 'archive-then-delete', enabled: true },
          { id: '22222222-2222-4222-8222-222222222222', account: 'all', folder: 'Trash', age: 90, unit: 'days', action: 'delete', enabled: true },
        ],
        // Automatic Backup Schedule (Backup tab): turns on the frequency
        // picker BackupSchedule.jsx only renders once this is true.
        // Not in the groups set: its first run puts a "Backing up" chip in the
        // sidebar the group shots are about.
        backupGlobalEnabled: !GROUPS,
        // Migration (Migration tab): a job already in flight, so the shot
        // shows real progress and a folder checklist instead of step 1 of an
        // empty wizard. Source/dest are two of this run's own mock accounts —
        // MigrationSettings.jsx resolves them by email to draw the avatars.
        ...(ONBOARDING || GROUPS ? {} : { activeMigration: {
          status: 'running',
          source_email: accounts[0].email,
          dest_email: accounts[1].email,
          migrated_emails: 128,
          total_emails: 240,
          skipped_emails: 4,
          failed_emails: 0,
          elapsed_seconds: 96,
          current_folder: 'INBOX',
          folders: [
            { source_path: 'INBOX', status: 'completed', total: 80, done: 80 },
            { source_path: 'Archive', status: 'in_progress', total: 160, done: 48 },
          ],
        } }),
        ...(GROUPS ? GROUP_DEMO.GROUP_SETTINGS : {}),
      },
    },
    // Theme lives in its OWN persisted store, not in `mailvault-settings` —
    // seeding only the settings key leaves every shot on the store defaults
    // (dark / indigo), which is how the whole set came out indigo before.
    // zustand defaults an absent `version` to 0, so 0 is what it must be here.
    'mailvault-theme': {
      version: 0,
      state: { theme: THEME, palette: process.env.SHOTS_PALETTE || 'blue' }, // blue: the default since 2988481a5
    },
  }, null, 2));
  console.log(`[shots] seeded ${path}`);
}

/**
 * 50,000 messages in the first demo account's vault, before the app boots — the
 * daemon's first index pass then builds the index over them, exactly as it would
 * for someone whose archive is that big.
 */
function seedSearch50kVault(accountId) {
  const maildir = join(appDataDir(dataDir), 'Maildir');
  const template = process.env.SHOTS_CORPUS_DIR;
  if (template) {
    mkdirSync(maildir, { recursive: true });
    // `cp -c` clones on APFS: near-instant and no extra disk per pass.
    execFileSync('cp', ['-Rc', join(template, 'Maildir', accountId), maildir]);
  } else {
    writeCorpus(appDataDir(dataDir), accountId);
  }
  console.log(`[shots] seeded the 50,000-message vault for ${accountId}`);
}

export const config = {
  runner: 'local',
  specs: [CONTACTS ? './scripts/screenshots/contacts-shots.js'
    : ONBOARDING ? './scripts/screenshots/onboarding-shots.js'
    : SEARCH50K ? './scripts/screenshots/search50k-shots.js' : './scripts/screenshots/shots.js'],
  maxInstances: 1,
  capabilities: [{
    browserName: 'wry',
    'tauri:options': { application: appBinary },
  }],
  // webdriver 9.24 sets `Content-Length` by hand on every request that carries a
  // body, and the undici it bundles (6.28) rejects that pairing outright:
  // POST /session fails with UND_ERR_INVALID_ARG before it reaches the driver,
  // so the run dies without ever launching the app. Node's own newer undici
  // accepts it, which is why this only bites on some machines. Dropping the
  // header costs nothing — fetch computes the length itself.
  transformRequest: (req) => { req.headers?.delete?.('content-length'); return req; },

  framework: 'mocha',
  reporters: ['spec'],
  mochaOpts: { ui: 'bdd', timeout: 300000 },
  connectionRetryCount: 15,

  onPrepare: async function () {
    console.log(`[shots] locale: ${LOCALE_DIR} (app ${APP_LOCALE}), HOME: ${dataDir}, driver: ${driverBin} on ${driverPort}`);
    try { execFileSync('pkill', ['-x', driverBin]); } catch { /* none running */ }

    let accounts = [];
    if (!ONBOARDING) {
      buildMockServer();
      mockServers = await Promise.all(DEMO_ACCOUNTS.map((a, i) => startMockImap(CONTACTS && i === 0 ? withContactsCc(a.scenario()) : a.scenario())));
      accounts = DEMO_ACCOUNTS.map((a, i) => mockAccount({
        id: a.id, email: a.email, name: a.name,
        port: mockServers[i].port, smtpPort: mockServers[i].smtpPort,
      }));
    }
    const credentialsPath = seedAccounts(dataDir, accounts);
    seedFrontendSettings(accounts);
    if (SEARCH50K) seedSearch50kVault(accounts[0].id);

    // capture.js pins the screenshot to the window owned by this exact binary —
    // see appPid() there. Without it a MailVault the user already has open is a
    // larger, equally valid match.
    process.env.SHOTS_APP_BINARY = appBinary;
    process.env.SHOTS_ACCOUNTS = JSON.stringify(accounts);
    process.env.SHOTS_DATA_DIR = dataDir;
    mockServers.forEach((s, i) => console.log(`[shots] mock IMAP ${DEMO_ACCOUNTS[i].email}: ${s.port}`));

    return new Promise((res) => {
      tauriWd = spawn(driverBin, ['--port', String(driverPort)], {
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
        env: {
          ...process.env,
          HOME: dataDir,
          MAILVAULT_TEST_CREDENTIALS: credentialsPath,
          MAILVAULT_IMAP_PLAINTEXT: '1',
          // The download-mode eviction worker stays off: its first pass would
          // delete seeded cache copies and add a UID FETCH mid-suite.
          MAILVAULT_DISABLE_EVICTION: '1',
          // Same for the Hoarder worker: it would fill the vault from every
          // mock folder and add LIST / UID FETCH commands mid-suite.
          MAILVAULT_DISABLE_HOARDER: '1',
        },
      });
      let started = false;
      const check = (d) => {
        const out = d.toString();
        console.log('[tauri-wd]', out.trim());
        if (!started && (out.includes('listening') || out.includes(String(driverPort)))) { started = true; res(); }
      };
      tauriWd.stdout.on('data', check);
      tauriWd.stderr.on('data', check);
      setTimeout(() => { if (!started) { started = true; res(); } }, 5000);
    });
  },

  before: function () {
    browser.demoAccounts = JSON.parse(process.env.SHOTS_ACCOUNTS || '[]');
    browser.shotsDataDir = dataDir;
  },

  onComplete: function () {
    mockServers.forEach((s) => s.stop());
    if (tauriWd) {
      try { process.kill(-tauriWd.pid, 'SIGTERM'); } catch { /* gone */ }
    }
  },

  port: driverPort,
};
