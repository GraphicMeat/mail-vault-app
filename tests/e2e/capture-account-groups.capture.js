import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { waitForApp, reloadApp, openSettings, closeSettings, clickSettingsNav, systemDark } from './helpers.js';

const wait = (predicate, message) => browser.waitUntil(predicate, { timeout: 15000, interval: 100, timeoutMsg: message });

// The group and tag fields are React Aria combo boxes: their options open in a popover on the body.
const OPTIONS = '.review-typeahead [role="option"]';
/** Clicks the option that holds every one of `parts`, once the list shows it. */
const pickOption = (...parts) => wait(() => browser.execute((sel, wanted) => {
  const option = [...document.querySelectorAll(sel)].find(item => wanted.every(part => item.textContent.includes(part)));
  option?.click();
  return !!option;
}, OPTIONS, parts), `Option ${parts.join(' ')} did not render`);
const hasOption = (...parts) => browser.execute((sel, wanted) => [...document.querySelectorAll(sel)]
  .some(option => wanted.every(part => option.textContent.includes(part))), OPTIONS, parts);
/** Clicks a group's pill by name: a group once named stays in the cloud, so places shift. */
const clickPill = (name) => browser.execute(wanted => [...document.querySelectorAll('.account-group-cloud button')]
  .find(button => button.textContent.startsWith(wanted)).click(), name);
const chipText = (field) => browser.execute(sel => document.querySelector(`${sel} .typeahead-chip`)?.textContent.trim() ?? null, field);

async function setGroupDraft(value) {
  await browser.execute(text => {
    const input = document.querySelector('input[id^="account-group-"]');
    input.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }, value);
}

async function assignedGroup(accountId, expected) {
  await wait(() => browser.execute(id => window.__SETTINGS_STORE__.getState().accountGroups[id], accountId)
    .then(name => expected == null ? name == null : name === expected), `Expected account group ${expected || '(none)'}`);
}

async function setMode(theme) {
  assert.equal(await systemDark(theme === 'dark'), null);
  await wait(() => browser.execute(value => document.documentElement.getAttribute('data-theme') === value, theme), `Theme ${theme} did not apply`);
}

async function captureScreen(name, selector, capture, activateAppWindow) {
  await wait(() => browser.execute(value => {
    const element = document.querySelector(value);
    return !!element && element.getBoundingClientRect().height > 0;
  }, selector), `${name}: ${selector} not reached`);
  await browser.execute(() => {
    document.querySelectorAll('[data-capture-exclude][role="alert"] button[aria-label]').forEach(button => button.click());
  });
  activateAppWindow();
  await browser.pause(500);
  capture(name);
  writeFileSync(resolve(process.env.HARNESS_SHOTS_OUT || '.artifacts', `${name.slice(0, name.lastIndexOf('-'))}.reached`), `${selector}\n`);
}

describe('Account groups capture', function () {
  this.timeout(180000);

  it('captures grouped sidebar, settings, and collapsed rail', async () => {
    assert.equal(await waitForApp(), 'ready');
    assert.ok(browser.mockAccounts.length >= 3, 'Three mock accounts required');
    await browser.executeAsync(done => window.__TAURI_INTERNALS__.invoke('daemon_rpc', {
      method: 'tags.ensure', params: { name: 'Capture tag', color: '' },
    }).then(() => done(null), error => done(String(error)))).then(error => assert.equal(error, null));
    assert.equal(await reloadApp(), 'ready'); // the page reads the tags when it starts
    await browser.setWindowRect(0, 0, 1280, 1000);
    const [personal, workOne, workTwo] = browser.mockAccounts;
    await browser.execute((a, b, c) => window.__SETTINGS_STORE__.setState({
      language: 'en', sidebarAccounts: 'list', sidebarFolders: 'shared', sidebarCollapsed: false,
      hiddenAccounts: {}, accountOrder: [a, b, c],
      accountGroups: { [a]: 'Personal', [b]: 'Work', [c]: 'Work' },
      displayNames: { [a]: 'Personal mail', [b]: 'Work mail', [c]: 'Team mail' },
      unreadPerAccount: { [a]: 3, [b]: 7 },
    }), personal.id, workOne.id, workTwo.id);
    await wait(() => browser.execute(() => !!document.querySelector('.sidebar-account-list [role="group"][aria-label="Work"]')),
      'Grouped sidebar did not render');
    const out = resolve(process.env.HARNESS_SHOTS_OUT || '.artifacts');
    mkdirSync(out, { recursive: true });
    process.env.SHOTS_APP_BINARY = resolve('target/debug/mailvault');
    process.env.SHOTS_OUT = out;
    const { capture, activateAppWindow } = await import('../../scripts/screenshots/capture.js');
    for (const theme of ['light', 'dark']) {
      await setMode(theme);
      // Each theme names its groups anew: a group once named stays listed, and is then not offered as new.
      await browser.execute(() => window.__SETTINGS_STORE__.setState({ accountGroupList: ['Personal', 'Work'] }));
      await captureScreen(`sidebar-account-groups-${theme}`, '.sidebar-account-list [role="group"][aria-label="Work"]', capture, activateAppWindow);
      await openSettings();
      assert.equal(await clickSettingsNav('Accounts'), true);
      await wait(() => browser.execute(() => !!document.querySelector('.account-settings-list')
        && !!document.querySelector('input[id^="account-group-"]')), 'Account group settings did not render');
      const accountButtons = await $$('.account-settings-account-button');
      await accountButtons[1].click();
      await wait(async () => (await chipText('.account-group-field')) === 'Work'
        && browser.execute(() => !!document.querySelector('.account-group-field [role="group"][aria-label="Existing groups"]')),
      'Work account group picker did not render');
      await captureScreen(`settings-account-group-${theme}`, '.account-group-field [data-testid="account-group-chip"]', capture, activateAppWindow);
      await setGroupDraft('Stu');
      await wait(() => hasOption('Create', 'Stu'), 'Create Stu option did not render');
      await captureScreen(`settings-account-group-create-${theme}`, OPTIONS, capture, activateAppWindow);
      await pickOption('Create', 'Stu');
      await assignedGroup(workOne.id, 'Stu');
      await $('.account-group-field [data-testid="account-group-chip"]').click();
      await assignedGroup(workOne.id, undefined);
      await setGroupDraft('Wo');
      await pickOption('Work');
      await assignedGroup(workOne.id, 'Work');
      await setGroupDraft('Draft');
      await $('.account-group-field [data-testid="account-group-chip"]').click();
      await assignedGroup(workOne.id, undefined);
      await clickPill('Work');
      await assignedGroup(workOne.id, 'Work');
      await clickPill('Personal');
      await assignedGroup(workOne.id, 'Personal');
      assert.equal(await browser.execute(() => [...document.querySelectorAll('.account-group-cloud button')].find(button => button.textContent.startsWith('Personal')).getAttribute('aria-pressed')), 'true');
      await clickPill('Personal');
      await assignedGroup(workOne.id, undefined);
      await clickPill('Work');
      await assignedGroup(workOne.id, 'Work');
      await browser.setWindowRect(0, 0, 375, 800);
      assert.equal(await browser.execute(() => innerWidth), 375, 'Narrow capture must have a 375px webview');
      // At phone width Settings is a list of pages: the account, then its Profile.
      await wait(() => browser.execute(id => {
        const row = document.querySelector(`.settings-phone [data-account-id="${id}"] .account-settings-account-button`);
        row?.click();
        return !!row;
      }, workOne.id), 'Narrow account list did not render');
      assert.equal(await clickSettingsNav('Profile'), true);
      await wait(() => browser.execute(() => {
        const cloud = document.querySelector('.account-group-cloud');
        cloud?.scrollIntoView({ block: 'center', behavior: 'instant' });
        const box = cloud?.getBoundingClientRect();
        return !!box && box.height > 0 && box.top >= 0 && box.bottom <= innerHeight;
      }),
        'Group cloud did not fit in the narrow window');
      await captureScreen(`settings-account-group-mobile-${theme}`, '.account-group-field [role="group"]', capture, activateAppWindow);
      await browser.setWindowRect(0, 0, 1280, 1000);
      await closeSettings();
      await browser.execute(() => window.__SETTINGS_STORE__.setState({ sidebarCollapsed: true }));
      await wait(() => browser.execute(emails => {
        const rail = document.querySelector('.sidebar-collapsed-accounts');
        const chips = [...(rail?.querySelectorAll('.sidebar-collapsed-group') || [])];
        const rows = emails.map(email => [...(rail?.querySelectorAll('button[aria-label]') || [])]
          .find(button => button.getAttribute('aria-label').includes(email)));
        if (chips.length !== 2 || rows.some(row => !row)) return false;
        const visible = element => {
          element.scrollIntoView({ block: 'nearest', behavior: 'instant' });
          const item = element.getBoundingClientRect();
          const pane = rail.getBoundingClientRect();
          return item.top >= pane.top && item.bottom <= pane.bottom;
        };
        return [...rows, ...chips].every(visible);
      }, browser.mockAccounts.slice(0, 3).map(account => account.email)), 'Collapsed avatars and group chips must each be reachable');
      await captureScreen(`sidebar-collapsed-groups-${theme}`, '.sidebar-collapsed-accounts .sidebar-collapsed-group', capture, activateAppWindow);
      await browser.execute(() => window.__SETTINGS_STORE__.setState({ sidebarCollapsed: false }));
      await wait(() => browser.execute(() => !!document.querySelector('.sidebar-account-list [role="group"][aria-label="Work"]')),
        'Expanded sidebar did not return');
      await openSettings();
      assert.equal(await clickSettingsNav('Views'), true);
      await wait(() => browser.execute(() => !!document.querySelector('[data-testid="views-row-builtin-starred"]')),
        'Starter view did not load');
      await $('[data-testid="views-row-builtin-starred"]').click();
      await wait(() => browser.execute(() => !!document.querySelector('#view-tags')),
        'View tag picker did not render');
      await browser.execute(() => document.querySelector('#view-tags').scrollIntoView({ block: 'center', behavior: 'instant' }));
      await browser.pause(500); // a scroll closes the list
      await browser.execute(() => {
        const input = document.querySelector('#view-tags');
        input.focus({ preventScroll: true });
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'Capture');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await pickOption('Capture tag');
      await wait(async () => (await chipText('.view-editor')) === 'Capture tag', 'View tag chip did not render');
      await captureScreen(`settings-view-tags-${theme}`, '.view-editor .typeahead-chip button', capture, activateAppWindow);
      await $('.view-editor .typeahead-chip button').click();
      await closeSettings();
    }
  });
});
