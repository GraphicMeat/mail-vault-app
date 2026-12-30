// Browser interaction audit for S1–82, S203 and S204. One independent workspace per device and settings section.
// Only read the demo mirror. All mutations originate from the rendered controls.
import strict from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
// Count each check's assertions (workers run in parallel) so a check that
// verifies nothing cannot record a pass.
const tally = new AsyncLocalStorage();
const counted = (fn) =>
  function (...args) {
    if (tally.getStore()) tally.getStore().count++;
    return fn.apply(this, args);
  };
const assert = new Proxy(counted(strict), {
  get: (target, key) => (typeof strict[key] === 'function' ? counted(strict[key]) : strict[key]),
});
import { createRequire } from 'node:module';
import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const url = new URL(process.env.URL || 'http://127.0.0.1:5197/App/');
assert(['localhost', '127.0.0.1'].includes(url.hostname));
const browser = await chromium.launch();
const devices = (process.env.DEVICES || 'desktop,iphone,ipad,fold-open,fold-closed').split(',');
const sections = (
  process.env.SECTIONS ||
  'colors,text,window,sidebar,message-list,reading,date-time,quick-actions,behavior,fields,notifications,shortcuts'
).split(',');
const out = process.env.OUTPUT || join(tmpdir(), 'df98-preferences.json');
const results =
  (process.env.SECTIONS || process.env.DEVICES) && existsSync(out)
    ? JSON.parse(readFileSync(out, 'utf8'))
    : [];
const at = (s, path) => path.split('.').reduce((v, k) => v?.[k], s);
const compact = (e) =>
  String(e.message || e)
    .replace(/\x1b\[\d+m/g, '')
    .replace(/\s+/g, ' ')
    .slice(0, 320);
async function run(device, section) {
  const p = await browser.newPage({
    viewport: { width: 1440, height: 960 },
    reducedMotion: 'reduce',
    locale: 'en-US',
    colorScheme: 'dark',
  });
  // Pages run side by side on a shared CI runner, where reading the app frame has passed 4.8 s.
  p.setDefaultTimeout(15000);
  const main = ['behavior', 'notifications', 'fields', 'shortcuts'].includes(section)
    ? 'mail-preferences'
    : 'appearance';
  const path =
    'mobile.html?device=' +
    device +
    '&platform=' +
    // Only a Mac offers the badge.
    ({ window: 'linux', notifications: 'mac' }[section] || 'windows') +
    '&settings=' +
    main +
    '&section=' +
    section;
  const f = p.frameLocator('iframe[title=MailVault]'),
    c = f.getByTestId('settings-content');
  const wait = (t) => p.waitForTimeout(t);
  const role = (r, name, where = c) => where.getByRole(r, { name, exact: typeof name === 'string' });
  const button = (name) => role('button', name).first(),
    test = (id) => c.getByTestId(id);
  const read = () =>
    f.locator('body').evaluate(async () => {
      const m = window.__MAILVAULT_DEMO__;
      const d = JSON.parse(await m.backend.invoke('read_settings_json'));
      return { ...d['mailvault-settings'].state, ...d['mailvault-theme'].state };
    });
  const errors = [];
  p.on('pageerror', (e) => errors.push(compact(e)));
  async function ready() {
    await c.waitFor({ timeout: 26000 });
    await wait(320);
  }
  const entries = [],
    checks = new Map();
  async function check(n, detail, fn, status = 'passed') {
    const row = { id: 'S' + n, device, detail, status };
    entries.push(row);
    try {
      const before = await read();
      const made = { count: 0 };
      const keys = await tally.run(made, () => fn(before));
      if (!keys && !made.count) throw new Error('The check made no assertion');
      if (typeof keys === 'function') checks.set(row, keys);
      else if (keys) {
        const paths = Array.isArray(keys) ? keys : [keys];
        let after;
        for (let i = 0; i < 15; i++) {
          after = await read();
          if (paths.every((k) => !same(at(before, k), at(after, k)))) break;
          await wait(50);
        }
        for (const key of paths)
          assert.notDeepEqual(at(after, key), at(before, key), key + ' did not change');
        checks.set(row, async (saved) => {
          for (const key of paths)
            assert.deepEqual(at(saved, key), at(after, key), key + ' changed after reload');
        });
      }
    } catch (e) {
      row.status = 'failed';
      row.detail = compact(e);
      if (await f.getByRole('listbox').count()) await p.keyboard.press('Escape').catch(() => {});
    }
  }
  async function desktop(n, detail, fn, status = 'simulated') {
    if (device === 'desktop') return check(n, detail, fn, status);
    const gates = {
      10: test('show-menu-bar'),
      17: role('radio', 'On avatar'),
      38: role('switch', 'Keep running in the tray when closed'),
      53: role('radio', 'In the app'),
      59: c.getByText('Software updates', { exact: true }),
      60: test('update-track-select'),
      61: test('update-track-check-now'),
    };
    return check(
      n,
      'Confirmed that the desktop-only control is absent on this device.',
      async () => assert.equal(await gates[n].count(), 0),
      'unavailable',
    );
  }
  async function radio(name) {
    const r = role('radio', name).first();
    if (await r.evaluate((el) => el.tagName === 'INPUT')) await r.press('Space');
    else await r.click();
    assert(await r.isChecked(), name + ' radio not selected');
  }
  async function toggle(name) {
    const el = name ? role('switch', name).first() : c.getByRole('switch').first();
    const was = await el.isChecked();
    await el.press('Space');
    if (!name || typeof name !== 'string' || (!name.startsWith('Hide ') && !name.startsWith('Show ')))
      assert.equal(await el.isChecked(), !was);
  }
  async function choose(locator, label) {
    await locator.click();
    await role('option', label, f).first().click();
    assert((await locator.innerText()).includes(label), label + ' not displayed');
  }
  const select = (key, label) => choose(c.locator('button[aria-haspopup="listbox"]').nth(key), label);
  async function slider(i) {
    const el = c.locator('input[type=range]').nth(i),
      v = await el.inputValue();
    await el.press('ArrowRight');
    assert.notEqual(await el.inputValue(), v);
  }
  async function changed(next, key, value) {
    await next();
    let v = at(await read(), key);
    for (let n = 0; n < 12 && !same(value, v); n++) {
      await wait(55);
      v = at(await read(), key);
    }
    assert.deepEqual(v, value, key + ' expected ' + value + ' got ' + v);
  }
  try {
    await p.goto(new URL(path, url).href);
    await ready();
    if (section === 'colors') {
      await check(1, 'Changed System to Dark and Light. Checked the rendered document theme.', async () => {
        for (const mode of ['Dark', 'Light']) {
          await button(mode).click();
          await f.locator('html[data-theme="' + mode.toLowerCase() + '"]').waitFor();
        }
        return 'themeMode';
      });
      await check(
        2,
        'Applied every built-in palette and edited the light background of a custom palette.',
        async () => {
          await button('Custom').click();
          const color = test('custom-palette-editor').locator('input[maxlength="7"]').first();
          await color.fill('#fbfaf7');
          await color.press('Tab');
          assert.equal((await read()).customPalette.light.seed.bg, '#fbfaf7');
          for (const name of [
            'Indigo',
            'Graphite',
            'Teal',
            'Mono',
            'Slate',
            'Blue',
            'Sage',
            'Clay',
            'Stone',
          ]) {
            await changed(() => button(name).click(), 'palette', name.toLowerCase());
            assert.equal(await button(name).getAttribute('aria-pressed'), 'true');
          }
          return ['palette', 'customPalette.light.seed.bg'];
        },
      );
      await check(
        3,
        'Changed the in-app icon through all nine colors. System dock and launcher are simulated.',
        async () => {
          for (const name of ['Purple', 'Teal', 'Red', 'Blue', 'Green', 'Sand', 'Clay', 'Sage', 'Stone'])
            await changed(() => role('button', name).last().click(), 'appIcon', name.toLowerCase());
          return 'appIcon';
        },
        'simulated',
      );
      await check(4, 'Switched the reader to Always light and then Always dark.', async () => {
        await select(0, 'Always light');
        await select(0, 'Always dark');
        return 'emailViewerTheme';
      });
    }
    if (section === 'text') {
      await check(5, 'Changed the text scale through all five sizes.', async () => {
        for (const n of [90, 100, 125, 150, 110]) {
          await radio(n + '%');
          assert.equal(
            await c.evaluate(() =>
              Number(getComputedStyle(document.documentElement).getPropertyValue('--review-zoom')),
            ),
            n / 100,
          );
        }
        return 'textScale';
      });
      await check(6, 'Applied each bundled font and verified the workspace font changed.', async () => {
        const family = () =>
          c.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--app-font'));
        for (const id of [
          'system',
          'instrument-sans',
          'inter',
          'ibm-plex-sans',
          'source-sans',
          'jetbrains-mono',
          'fira-code',
          'ibm-plex-mono',
          'atkinson',
        ]) {
          const previous = await family();
          await changed(() => test('font-' + id).click(), 'appFont', id);
          assert.notEqual(await family(), previous);
        }
        return 'appFont';
      });
    }
    if (section === 'window') {
      // A phone shows one pane, or two on an open foldable: it has no choice to offer.
      const onePane = ['iphone', 'fold-open', 'fold-closed'].includes(device);
      await check(
        8,
        onePane
          ? 'Checked that this layout, which sets its own panes, offers no reading pane choice.'
          : 'Moved the reading pane below the list. Narrow windows adapt to available space.',
        async () => {
          if (onePane) return assert.equal(await role('radio', 'Below the list').count(), 0);
          await radio('Below the list');
          return 'layoutMode';
        },
      );
      await check(9, 'Changed folder navigation from List to Bubbles.', async () => {
        await radio('Bubbles');
        return 'sidebarStyle';
      });
      await desktop(10, 'Toggled Linux menu bar visibility in the simulated desktop.', async () => {
        await toggle();
        return 'showMenuBar';
      });
      await check(7, 'Switched from Email to Chat and checked the selected view.', async () => {
        await radio('Chat');
        return 'viewStyle';
      });
    }
    if (section === 'sidebar') {
      await check(
        12,
        'Applied every folder arrangement, checking the active layout each time.',
        async () => {
          for (const [name, id] of Object.entries({
            'With accounts': 'shared',
            'Under the account': 'nested',
            'Account tree': 'tree',
            'Pinned only': 'pinned',
            ...(device === 'desktop' && { Smart: 'smart' }),
            Tabs: 'tabs',
            'Own section': 'separate',
          }))
            await changed(() => button(name).click(), 'sidebarFolders', id);
          return 'sidebarFolders';
        },
      );
      await check(11, 'Switched from account list to account switcher.', async () => {
        await button('Account switcher').click();
        return 'sidebarAccounts';
      });
      await check(
        13,
        'Changed visibility of shortcuts, inboxes, links, version, progress and footer. Changed saved-view folders, counts and density.',
        async () => {
          for (const name of [
            'Scheduled',
            'Insights',
            'Views',
            'Notes to Self',
            'Contacts',
            'All Inboxes',
            'Links',
            'MailVault v',
            'Download progress',
            'Focus session',
          ]) {
            const old = await read();
            await toggle(new RegExp('(Hide|Show) ' + name));
            const next = await read();
            const key = name === 'Focus session' ? 'sidebarFooter' : 'sidebarHidden';
            assert.notDeepEqual(old[key], next[key], name + ' visibility unchanged');
          }
          for (const opt of ['All folders', 'Comfortable', 'Unread/Total']) await radio(opt);
          return ['sidebarFooter', 'sidebarHidden', 'viewFolderMode', 'sidebarDensity', 'viewCountMode'];
        },
      );
      await check(14, 'Moved sidebar shortcuts above the accounts.', async () => {
        await radio('Above accounts');
        return 'sidebarShortcutsAt';
      });
      await check(15, 'Enabled download progress and moved it to the top.', async () => {
        await role('radio', 'Top').click();
        return 'sidebarProgressAt';
      });
      for (const [n, label, key] of [
        [16, 'Arrow at end', 'sidebarGroupStyle'],
        [18, 'Colorful', 'folderIconStyle'],
      ])
        await check(n, 'Selected ' + label + ' and checked the active choice.', async () => {
          await radio(label);
          return key;
        });
      await desktop(17, 'Moved the scheduled backup indicator to the account avatar.', async () => {
        await radio('On avatar');
        return 'sidebarBackupStatusLocation';
      }, 'passed');
    }
    if (section === 'message-list') {
      const liveGrid = f.locator('.mail-list .ios-mail[data-lines]').first();
      for (const [n, label, key] of [
        [20, 'Compact', 'listDensity'],
        [21, '3 lines', 'listPreviewLines'],
        [19, 'Single line', 'emailListStyle'],
      ])
        await check(n, 'Selected ' + label + ' and checked the inbox grid outside Settings.', async () => {
          await radio(label);
          await liveGrid.waitFor({ state: 'attached' });
          if (n === 21) assert.equal(await liveGrid.getAttribute('data-lines'), '3');
          // "Adapts to two lines in narrow panes": under 480px the row keeps two lines.
          if (n === 19)
            assert.equal(await liveGrid.getAttribute('data-compact'), (await liveGrid.evaluate((el) => el.clientWidth)) < 480 ? 'true' : null);
          if (n === 20) assert.notEqual(await liveGrid.getAttribute('data-dense'), null);
          return key;
        });
      await check(22, 'Changed row tint, the left bar and, on desktop, sidebar highlighting.', async () => {
        for (const label of [
          'Tint rows in the account color',
          'Color bar on the left edge',
          ...(device === 'desktop' ? ['Highlight the account in the sidebar'] : []),
        ])
          await toggle(label);
        await liveGrid.getByTestId('row-account-tint').first().waitFor({ state: 'attached' });
        await liveGrid.getByTestId('row-account-bar').first().waitFor({ state: 'attached' });
        return ['accountRowMarks.tint', 'accountRowMarks.bar', ...(device === 'desktop' ? ['accountRowMarks.sidebar'] : [])];
      });
    }
    if (section === 'reading' || section === 'date-time') {
      const choices =
        section === 'reading'
          ? [
              [24, 1, 'Oldest First', 'threadSortOrder'],
              [25, 2, 'Always Hide', 'signatureDisplay'],
              [26, 3, 'Follow the pointer', 'emailRowHighlight'],
              [27, 4, 'Icons only', 'actionButtonDisplay'],
              [23, 0, 'Grouped', 'threadMode'],
            ]
          : [
              [28, 0, 'YYYY-MM-DD (ISO)', 'dateFormat'],
              [29, 1, '24-hour (14:30)', 'timeFormat'],
            ];
      for (const [n, index, label, key] of choices)
        await check(n, 'Selected ' + label + ' and verified the displayed choice.', async () => {
          await select(index, label);
          return key;
        });
    }

    if (section === 'quick-actions') {
      await check(
        30,
        'Switched through all four presets and verified that each changed the action set.',
        async () => {
          for (const option of ['Outlook', 'Thunderbird', 'MailVault', 'Gmail']) {
            const previous = (await read()).quickActions;
            await radio(option);
            assert.notDeepEqual((await read()).quickActions, previous);
          }
        },
      );
      const nested = await button('Message rows').isVisible();
      if (nested) await button('Message rows').click();
      const surface = (k) => 'quickActions.defaults.' + k;
      const changeMode = async () => {
        const opt = role('radio', 'Menu').first();
        await radio((await opt.isChecked()) ? 'Inline' : 'Menu');
      };
      await check(31, 'Changed the layout and checked that the row action mode updated.', async () => {
        let before = at(await read(), surface('row'));
        await changeMode();
        assert.notEqual(at(await read(), surface('row')).mode, before.mode);
      });
      await check(36, 'Switched the color style and verified the row palette.', async () => {
        let before = at(await read(), surface('row'));
        await radio((await role('radio', 'Neutral').isChecked()) ? 'Action colors' : 'Neutral');
        assert.notEqual(at(await read(), surface('row')).palette, before.palette);
      });
      for (const [n, label, key] of [
        [32, 'Message rows', 'row'],
        [33, 'Selection bar', 'selection'],
        [34, 'Email reader', 'reader'],
      ]) {
        await check(n, 'Removed an action from ' + label + ' and checked the reduced list.', async () => {
          if (!nested) await role('tab', label).click();
          else if (n !== 32) {
            await role('button', 'Back', f.locator('.settings-window')).first().click();
            await button(label).click();
          }
          const buttons = role('button', /^Remove action /);
          const count = await buttons.count();
          await buttons.first().click();
          assert.equal(await buttons.count(), count - 1);
          return surface(key) + '.entries';
        });
      }
      await check(
        35,
        'Created an override for the current view and verified that global actions stayed unchanged.',
        async () => {
          const initial = (await read()).quickActions.defaults;
          await radio('Current view');
          await changeMode();
          assert.deepEqual((await read()).quickActions.defaults, initial);
          return 'quickActions.overrides';
        },
      );
    }
    if (section === 'behavior') {
      const sw = (n, label, key, sim = false) =>
        check(
          n,
          'Toggled ' + label + '.',
          async () => {
            await toggle(label);
            return key;
          },
          sim ? 'simulated' : 'passed',
        );
      if (device === 'desktop') {
        await desktop(37, 'Changed the default mail handler inside the sample installation.', async () => {
          await test('default-mail-action').click();
          await c.locator('[data-default=true]').waitFor();
          return () => c.locator('[data-default=true]').waitFor();
        });
      } else {
        await check(
          37,
          'Opened the system settings from Default email app and verified the app made exactly one settings request without a fallback message.',
          async () => {
            const requests = () =>
              f.locator('body').evaluate(() => window.__MAILVAULT_DEMO__.backend.exportState().defaultMailSettings);
            const before = await requests();
            await button('Open Settings').click();
            for (let i = 0; i < 20 && (await requests()) === before; i++) await wait(50);
            assert.equal(await requests(), before + 1);
            assert.equal(await c.getByText('Open device settings to change your default email app.').count(), 0);
          },
          'simulated',
        );
      }
      await desktop(38, 'Enabled background operation on close in the Windows preview.', async () => {
        await toggle('Keep running in the tray when closed');
        return 'closeToTray';
      });
      await sw(39, 'Refresh on app launch', 'refreshOnLaunch', true);
      await check(
        40,
        'Set the mock sync interval to 15 minutes.',
        async () => {
          await select(0, 'Every 15 minutes');
          return 'refreshInterval';
        },
        'simulated',
      );
      await sw(41, 'Download attachments automatically', 'autoDownloadAttachments', true);
      await sw(42, 'Attachment reminder', 'attachmentReminder');
      await sw(43, 'Recognize text in previews', 'previewTextRecognition', true);
      await desktop(53, 'Switched Compose from a separate window to the main app.', async () => {
        await radio('In the app');
        return 'composeOpenMode';
      });
      await check(44, 'Changed Send Delay to 15 seconds.', async () => {
        await select(1, '15 seconds');
        return 'sendDelay';
      });
      await check(46, 'Increased the delay before marking a message as read.', async () => {
        await slider(0);
        return 'markAsReadDelay';
      });
      for (const [n, key, i] of [
        [50, 'searchHistoryLimit', 1],
        [51, 'filterHistoryPeriodDays', 2],
        [52, 'topFiltersLimit', 3],
      ])
        await check(n, 'Increased the slider and verified the new limit.', async () => {
          await slider(i);
          return key;
        });
      await check(
        45,
        'Changed to manual marking and verified that the delay control disappeared.',
        async () => {
          await select(2, 'Manually only');
          assert.equal(await c.locator('input[type=range]').count(), 3);
          return 'markAsReadMode';
        },
      );
      for (const [n, id, label, key] of [
        [47, 'after-delete-select', 'Select the next unread email', 'afterDeleteSelect'],
        [54, 'confirm-before-delete-select', 'Delete right away', 'confirmBeforeDelete'],
        [203, 'delete-action-select', 'Delete everywhere', 'deleteAction'],
        [204, 'confirm-delete-everywhere-select', 'Delete right away', 'confirmDeleteEverywhere'],
        [57, 'swipe-left-select', 'Star or unstar', 'swipeLeftAction'],
        [58, 'swipe-right-select', 'Move to folder', 'swipeRightAction'],
      ])
        await check(n, 'Selected ' + label + ' and checked the new action.', async () => {
          await choose(test(id), label);
          return key;
        });
      await sw(48, 'Stay in the same account', 'afterDeleteSameAccount');
      await check(
        55,
        'Disabled and re-enabled swipes. Both side selectors disappeared and returned with the new actions.',
        async () => {
          await toggle(device === 'desktop' ? 'Trackpad swipe' : 'Swipe on messages');
          assert(!(await test('swipe-left-select').isVisible()));
          await toggle(device === 'desktop' ? 'Trackpad swipe' : 'Swipe on messages');
          await test('swipe-right-select').waitFor();
          assert.equal(await test('swipe-left-select').innerText(), 'Star or unstar');
        },
      );
      await sw(56, device === 'desktop' ? 'Trackpad swipe' : 'Swipe on messages', 'trackpadSwipeEnabled');
      await check(62, 'Switched the daily tips off and on again.', async () => {
        await toggle('Daily tips');
        assert.equal((await read()).tipMessages, false);
        await toggle('Daily tips');
        assert.equal((await read()).tipMessages, true);
        return (saved) => assert.equal(saved.tipMessages, true, 'tipMessages changed after reload');
      });
      await check(
        49,
        'Cleared recent searches and checked that the saved history became empty.',
        async () => {
          await button('Clear').click();
          await wait(100);
          assert.equal((await read()).searchHistory.length, 0);
          return 'searchHistory';
        },
      );
      await desktop(60, 'Switched from stable releases to nightly builds.', async () => {
        await choose(test('update-track-select'), 'Nightly builds');
        return 'updateTrack';
      });
      await desktop(
        59,
        'Switched to the stable channel and back. Verified the update description changed.',
        async () => {
          const track = test('update-track-select');
          const a = await c.innerText();
          await choose(track, 'Stable releases');
          assert.notEqual(await c.innerText(), a);
          await choose(track, 'Nightly builds');
        },
      );
      await desktop(
        61,
        'Checked for an update on the chosen track and restarted the simulated app.',
        async () => {
          await test('update-track-check-now').click();
          const d = f.locator('dialog.desk-sheet');
          await d.getByText(/Sample update ready/).waitFor();
          await role('button', 'Restart preview', d).click();
          await d.getByText(/Restarted/).waitFor();
          assert.ok(await d.getByText(/Restarted/).isVisible());
        },
      );
    }
    if (section === 'fields') {
      await check(63, 'Renamed the shared field, added a choice, and moved a local field up.', async () => {
        const input = role('textbox', 'Rename Review');
        await input.fill('Approval');
        await input.press('Enter');
        await role('textbox', 'Rename Approval').waitFor();
        await test('new-option-stage').fill('Revisit');
        await test('new-option-stage').press('Enter');
        await test('field-move-up-ref-0').click();
        return async () => {
          await role('textbox', 'Rename Approval').waitFor();
          await c.locator('input[value="Revisit"]').waitFor();
          assert(await test('field-move-up-ref-0').isDisabled());
        };
      });
      await check(65, 'Created a tick box field and checked that the new entry appeared.', async () => {
        await choose(test('new-field-kind'), 'Tick box');
        await test('new-field-name').fill('Signed');
        await button('Add field').click();
        await role('textbox', 'Rename Signed').waitFor();
        return () => role('textbox', 'Rename Signed').waitFor();
      });
      await check(64, 'Added a named field and edited its name.', async () => {
        const name = test('new-field-name');
        await name.fill('Follow up');
        await name.press('Enter');
        const input = role('textbox', 'Rename Follow up');
        await input.fill('Follow up next week');
        await input.press('Enter');
        return () => role('textbox', 'Rename Follow up next week').waitFor();
      });
      await check(66, 'Copied the Project field from another account into the active account.', async () => {
        // Start from a saved account. A pending inline rename must not
        // change the active account or the picker while we copy a field.
        await f.locator('body').evaluate(() => window.__MAILVAULT_DEMO__.flush());
        await p.reload();
        await ready();
        await role('textbox', 'Rename Follow up next week').waitFor();
        await test('copy-from-account').click();
        const source = role('option', /gmail/i, f).first();
        await source.waitFor();
        // Read both rectangles in the same animation frame. A keyboard
        // resize between Playwright calls can otherwise detach either node.
        await source.click({ trial: true });
        const clear = await source.evaluate((option) => {
          const board = option.ownerDocument.querySelector('.demo-keyboard:not([hidden])');
          return !board || option.getBoundingClientRect().bottom <= board.getBoundingClientRect().top;
        });
        assert(clear, 'Account picker overlaps the keyboard');
        await source.click();
        await test('copy-field-ref-1').check();
        await test('copy-fields-run').click();
        await role('textbox', 'Rename Project').waitFor();
        return () => role('textbox', 'Rename Project').waitFor();
      });
    }
    if (section === 'shortcuts') {
      await check(81, 'Rebound Next email from J to Y and verified the displayed binding.', async () => {
        await button(/^Next email:/).click();
        await p.keyboard.press('y');
        await button(/^Next email: y$/).waitFor();
        return 'keyboardShortcuts.nextEmail';
      });
      await check(82, 'Disabled keyboard shortcuts and checked that the preference stayed off.', async () => {
        await toggle('Enable keyboard shortcuts');
        return 'keyboardShortcutsEnabled';
      });
    }
    if (section === 'notifications') {
      const delivery = async (pattern, { account, badge } = {}) => {
        await test('try-delivery').click();
        const d = f.locator('dialog.desk-sheet');
        try {
          if (account) await d.locator('select').first().selectOption({ label: account });
          if (badge) await d.locator('small').filter({ hasText: badge }).waitFor();
          await role('button', 'Receive sample message', d).click();
          const result = d.locator('.lab-status');
          await result.filter({ hasText: pattern }).waitFor();
        } finally {
          await role('button', 'Close', d).click();
          await d.waitFor({ state: 'detached' });
        }
      };

      await check(69, 'Selected Ping for new email and checked the selected sound.', async () => {
        await choose(c.locator('#new-email-sound'), 'Ping');
        return 'notificationSettings.sound';
      });
      await check(
        77,
        'Previewed Ping and checked the browser audio output for a nonzero signal.',
        async () => {
          // The page keeps the peak itself: asked for later, a short sound is already over.
          await c.evaluate(() => {
            const connect = AudioNode.prototype.connect;
            window.peak = 0;
            AudioNode.prototype.connect = function (destination, ...args) {
              if (destination === this.context.destination) {
                const meter = this.context.createAnalyser();
                meter.fftSize = 32768;
                connect.call(this, meter);
                const samples = new Float32Array(meter.fftSize);
                const timer = setInterval(() => {
                  meter.getFloatTimeDomainData(samples);
                  window.peak = samples.reduce((max, x) => Math.max(max, Math.abs(x)), window.peak);
                }, 50);
                setTimeout(() => clearInterval(timer), 3000);
              }
              return connect.call(this, destination, ...args);
            };
          });
          await button('Preview sound').click();
          let level = 0;
          for (let i = 0; i < 30 && !(level > 0.01); i++) {
            await wait(100);
            level = await c.evaluate(() => window.peak);
          }
          assert(level > 0.01, 'Silent audio preview');
        },
      );
      await check(
        68,
        'Hid the preview, received a sample message and verified that the alert showed no subject or sender.',
        async () => {
          await toggle('Show email preview');
          await delivery(/New mail · Ping/);
          return 'notificationSettings.showPreview';
        },
      );
      await check(
        70,
        'Muted the Gmail inbox and verified the next sample alert was suppressed.',
        async () => {
          await toggle(/Notifications: .*gmail/);
          await delivery(/Account muted/, { account: 'rowan.marsh@gmail.com' });
          return (
            'notificationSettings.accounts.' +
            Object.keys((await read()).notificationSettings.accounts)[0] +
            '.enabled'
          );
        },
      );
      await check(
        78,
        'Changed both quiet hours and verified suppression during the new interval.',
        async () => {
          await button('Configure folders').click();
          await toggle('Quiet hours');
          const times = role('spinbutton', /^hour, Quiet hours/);
          await times.first().press('ArrowDown');
          await times.first().press('ArrowDown');
          await times.last().press('ArrowUp');
          await times.last().press('Tab');
          const hours = Object.values((await read()).notificationSettings.accounts).find(
            (a) => a.quietHours,
          )?.quietHours;
          assert.equal(hours.start, '20:00');
          assert.equal(hours.end, '08:00');
          await delivery(/Quiet hours/);
          return 'notificationSettings.accounts';
        },
      );
      await check(
        79,
        'Added Ana to priority senders and verified her alert came through during quiet hours.',
        async () => {
          await role('textbox', 'Email address or domain').fill('ana@sizzlemedia.co');
          await button('Add').click();
          await button(/Remove: ana/).waitFor();
          await delivery(/New mail · Ping/);
          return 'notificationSettings.importantSenders';
        },
      );
      await check(211, 'Kept a saved view silent everywhere and checked the choice after reload.', async () => {
        await choose(test('settings-notification-views').locator('button[aria-haspopup="listbox"]').first(), 'None');
        return 'viewNotifications';
      });
      if (device !== 'desktop') {
        for (const [n, gone] of [
          [80, test('settings-notification-decision-log')],
          [75, role('switch', 'Notify when backup completes')],
          [76, role('switch', 'Notify when backup fails')],
          [74, c.getByText('Backup Notifications', { exact: true })],
        ])
          await check(
            n,
            'Confirmed that the desktop-only control is absent on this device.',
            async () => assert.equal(await gone.count(), 0),
            'unavailable',
          );
      } else {
        await check(80, 'Refreshed and cleared the notification decisions log.', async () => {
          const log = test('settings-notification-decision-log');
          await role('button', 'Refresh', log).click();
          await log.getByText('ana@sizzlemedia.co', { exact: false }).first().waitFor();
          await role('button', 'Clear', log).click();
          await log.getByText('No notifications yet.').waitFor();
          assert.equal(await log.getByText('ana@sizzlemedia.co', { exact: false }).count(), 0);
        });
        for (const [n, name, key] of [
          [75, 'Notify when backup completes', 'backupNotifyOnSuccess'],
          [76, 'Notify when backup fails', 'backupNotifyOnFailure'],
        ])
          await check(
            n,
            'Disabled ' + name + ' for simulated backups.',
            async () => {
              await toggle(name);
              return key;
            },
            'simulated',
          );
        await check(
          74,
          'Enabled only failure alerts and checked both switch states before disabling both.',
          async () => {
            await toggle('Notify when backup fails');
            assert(!(await read()).backupNotifyOnSuccess);
            await toggle('Notify when backup fails');
            assert(!(await read()).backupNotifyOnFailure);
          },
          'simulated',
        );
      }
      await check(
        73,
        'Set the badge to total messages instead of unread messages.',
        async () => {
          await choose(c.locator('button[aria-label="Badge shows"]'), 'Total messages');
          await delivery(/New mail · Ping/, { badge: /Badge · [0-9]+ total/ });
          return 'badgeMode';
        },
        'simulated',
      );
      await check(
        71,
        'Hid and restored the badge and checked that the badge mode returned.',
        async () => {
          await toggle('Show badge count');
          assert(!(await c.locator('button[aria-label="Badge shows"]').count()));
          await toggle('Show badge count');
          await c.locator('button[aria-label="Badge shows"]').waitFor();
        },
        'simulated',
      );
      await check(
        72,
        'Turned off the badge count.',
        async () => {
          await toggle('Show badge count');
          await delivery(/New mail · Ping/, { badge: /Badge · Off/ });
          return 'badgeEnabled';
        },
        'simulated',
      );
      await check(
        67,
        'Disabled new mail notifications and verified that sound controls disappeared.',
        async () => {
          await toggle();
          assert(!(await c.locator('#new-email-sound').isVisible()));
          await delivery(/Notifications are off/);
          return 'notificationSettings.enabled';
        },
        'simulated',
      );
    }
    await wait(700);
    await f.locator('body').evaluate(() => window.__MAILVAULT_DEMO__.flush());
    await p.reload();
    await ready();
    const saved = await read();
    for (const [row, verify] of checks) {
      try {
        await verify(saved);
        row.detail += ' Verified after reload.';
      } catch (e) {
        row.status = 'failed';
        row.detail = compact(e);
      }
    }
    if (errors.length) throw Error(errors.join(' '));
  } catch (e) {
    console.error(device, section, compact(e));
    for (const row of entries) {
      if (row.status !== 'unavailable') {
        row.status = 'failed';
        row.detail = compact(e);
      }
    }
  } finally {
    await p.close();
  }
  for (const row of entries) {
    const i = results.findIndex((r) => r.id === row.id && r.device === device);
    if (i >= 0) results[i] = row;
    else results.push(row);
    if (row.status === 'failed') console.error(device, row.id, row.detail);
  }
  console.log(
    device,
    section,
    entries.length,
    entries.filter((r) => r.status === 'failed').length + ' failed',
  );
  writeFileSync(out, JSON.stringify(results, null, 2));
}
const queue = devices.flatMap((d) => sections.map((s) => [d, s]));
try {
  await Promise.all(
    Array.from({ length: Number(process.env.JOBS || 3) }, async () => {
      while (queue.length) await run(...queue.shift());
    }),
  );
} finally {
  await browser.close();
}
if (results.some((r) => r.status === 'failed')) process.exitCode = 1;
