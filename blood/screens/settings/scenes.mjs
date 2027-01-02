// The states of today's Settings that this package draws again.
const AT = '[data-testid=settings-page]';
const open = async page => {
  await page.keyboard.press('Escape');
  if (!(await page.$(AT))) await page.keyboard.press(await page.evaluate(() => /Mac/.test(navigator.platform)) ? 'Meta+,' : 'Control+,');
  await page.waitForSelector(AT, { timeout: 5000 }).catch(() => {});
};
const exact = text => new RegExp(`^\\s*${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`);
const go = (nav, ...tabs) => async page => {
  await open(page);
  if (nav) await page.locator('.settings-nav-item', { hasText: nav }).first().click();
  for (const tab of tabs) await page.locator(`${AT} [role=tab]`, { hasText: exact(tab) }).first().click();
  // The click scrolled the side list; a person who sees it all doesn't.
  await page.evaluate(() => { const nav = document.querySelector('.settings-nav-pages'); if (nav) nav.scrollTop = 0; });
};
// Scrolls what scrolls in the page by this much; far too much is the end.
const down = (act, by = 1e5) => async page => {
  await act(page);
  await page.evaluate(([at, by]) => {
    const all = [...document.querySelectorAll(`${at} *`)].filter(e => e.scrollHeight > e.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(e).overflowY) && !e.closest('.settings-sidebar') && e.tagName !== 'TEXTAREA');
    all.sort((a, b) => b.clientHeight * b.clientWidth - a.clientHeight * a.clientWidth)[0].scrollTop += by;
  }, [AT, by]);
};
const ADV = { settingsAdvanced: true };
const adv = act => ({ at: AT, settings: ADV, act });
const then = (act, more) => async page => { await act(page); await more(page); };
// Today takes the example's account by chance: always the first here.
const still = async page => { await page.evaluate(() => { Math.random = () => 0; }); };
const MAIL = 'Mail preferences', PRIVACY = 'Privacy';

const all = {
  'settings.appearance.regular': { at: AT, fresh: true, act: go() },
  'settings.mail.regular': { at: AT, act: go('Mail') },
  'settings.accounts.regular': { at: AT, act: go('Accounts') },
  'settings.help.regular': { at: AT, act: go('Help') },
  'settings.search.regular': { at: AT, act: then(go(), async page => { await page.locator('.settings-search input').first().fill('signature'); }) },
  'settings.search.none': { at: AT, act: then(go(), async page => { await page.locator('.settings-search input').first().fill('qqqq'); }) },
  'settings.peek.regular': { at: AT, fresh: true, act: then(go(), async page => { await page.locator('.settings-search input').first().fill('Link Safety Scanning'); await page.locator('.settings-search-result').first().click(); await page.clock.runFor(3000); }) },

  'settings.appearance.advanced': adv(go()),
  'settings.appearance.end': { at: AT, act: down(go()) },
  'settings.text.advanced': { at: AT, act: go('', 'Text') },
  'settings.window.advanced': { at: AT, act: go('', 'Window') },
  'settings.sidebar.advanced': { at: AT, act: go('', 'Sidebar') },
  'settings.sidebar.middle': { at: AT, act: down(go('', 'Sidebar'), 600) },
  'settings.sidebar.end': { at: AT, act: down(go('', 'Sidebar')) },
  'settings.messagelist.advanced': { at: AT, act: go('', 'Message list') },
  'settings.reading.advanced': { at: AT, act: go('', 'Reading') },
  'settings.reading.end': { at: AT, act: down(go('', 'Reading')) },
  'settings.datetime.advanced': { at: AT, act: go('', 'Date & time') },
  'settings.quickactions.advanced': { at: AT, act: then(still, go('', 'Quick actions')) },
  'settings.quickactions.end': { at: AT, act: then(still, down(go('', 'Quick actions'))) },

  'settings.behavior.advanced': adv(go(MAIL)),
  'settings.behavior.middle': { at: AT, act: down(go(MAIL), 620) },
  'settings.behavior.later': { at: AT, act: down(go(MAIL), 1240) },
  'settings.behavior.end': { at: AT, act: down(go(MAIL)) },
  'settings.fields.advanced': { at: AT, act: go(MAIL, 'Fields') },
  'settings.notifications.advanced': { at: AT, act: go(MAIL, 'Notifications') },
  'settings.notifications.middle': { at: AT, act: down(go(MAIL, 'Notifications'), 620) },
  'settings.notifications.end': { at: AT, act: down(go(MAIL, 'Notifications')) },
  'settings.shortcuts.advanced': { at: AT, act: go(MAIL, 'Keyboard Shortcuts') },
  'settings.shortcuts.middle': { at: AT, act: down(go(MAIL, 'Keyboard Shortcuts'), 620) },
  'settings.shortcuts.end': { at: AT, act: down(go(MAIL, 'Keyboard Shortcuts')) },
  'settings.language.advanced': { at: AT, act: go(MAIL, 'Language') },
  'settings.language.end': { at: AT, act: down(go(MAIL, 'Language')) },

  'settings.accounts.advanced': adv(go('Accounts')),
  'settings.accounts.end': { at: AT, act: down(go('Accounts')) },
  'settings.aliases.advanced': { at: AT, act: go('Accounts', 'Aliases') },
  'settings.connection.advanced': { at: AT, act: go('Accounts', 'Connection') },
  'settings.connection.end': { at: AT, act: down(go('Accounts', 'Connection')) },
  'settings.accountadvanced.advanced': { at: AT, act: go('Accounts', 'Advanced') },
  'settings.accountadvanced.end': { at: AT, act: down(go('Accounts', 'Advanced')) },
  'settings.groups.advanced': { at: AT, act: go('Accounts', 'Groups') },

  'settings.devices.advanced': adv(go('Devices')),
  'settings.security.advanced': adv(go(PRIVACY, 'Security')),
  'settings.security.end': { at: AT, act: down(go(PRIVACY, 'Security')) },
  'settings.tracking.advanced': { at: AT, act: go(PRIVACY, 'Tracker Blocking') },
  'settings.tracking.end': { at: AT, act: down(go(PRIVACY, 'Tracker Blocking')) },
  'settings.encryption.advanced': { at: AT, act: go(PRIVACY, 'Encryption') },
  'settings.encryption.end': { at: AT, act: down(go(PRIVACY, 'Encryption')) },
  'settings.network.advanced': { at: AT, act: go(PRIVACY, 'Network Activity') },
  'settings.network.end': { at: AT, act: down(go(PRIVACY, 'Network Activity')) },
  'settings.logs.advanced': adv(go('Diagnostics', 'Logs')),
  // The made-up app shows a page of its own here; without its mark the real one comes.
  'settings.daemon.advanced': { at: AT, act: then(async page => { await page.evaluate(() => { window.__MAILVAULT_DEMO__ = undefined; }); }, go('Diagnostics')) },
  'settings.help.advanced': adv(go('Help')),
  'settings.help.end': { at: AT, act: down(go('Help')) },

  'settings.sheet.advanced': { at: '[role=dialog]', fresh: true, act: async page => { await page.keyboard.press('Shift+?'); await page.waitForSelector('[role=dialog]', { timeout: 5000 }); } },
  'settings.bubble.advanced': { at: '[data-testid=settings-bubble]', settings: ADV, act: then(go('', 'Message list'), async page => { await page.locator(`${AT} [aria-label="Minimize Settings"]`).first().click(); }) },
  'settings.narrow.advanced': { at: AT, size: [640, 900], settings: ADV, ready: 'body', act: open },

  // Pages of other packages: only the frame is ours.
  'settings.storage.advanced': adv(go('Storage')),
};

// Four things are changed in today's before it is read:
// - the surfaces' tabs of Quick actions stay in the page, as the rule in settings.css says; another selector of it
//   pins them all the same, and then they cover the page's own tabs;
// - icons scrolled out of sight, which the reader takes for drawn (texts and boxes out of sight it leaves out);
// - the daily lessons of Help, which the plan leaves out: only the tour's row stays in their card;
// - "open in its own window" (data-testid settings-detach): this program has one window, so there is no such button.
const tidy = async page => {
  const hide = () => page.evaluate(at => {
    const root = document.querySelector(at);
    if (!root) return;
    const detach = root.querySelector('[data-testid=settings-detach]');
    if (detach) detach.style.display = 'none';
    const lessons = root.querySelector('[data-testid=settings-lessons]');
    if (lessons) {
      const rest = lessons.querySelector('[data-testid=lessons-restart]').parentElement, rows = rest.parentElement;
      for (const one of [...rows.parentElement.children, rest]) if (one !== rows) one.style.display = 'none';
      rows.style.cssText = 'margin: 0; padding: 0; border: 0';
      const page = lessons.closest('.settings-content, [class*=overflow-y-auto]');
      if (page && page.scrollTop > 0) page.scrollTop = page.scrollHeight;
    }
    for (const svg of root.querySelectorAll('svg')) {
      svg.style.visibility = '';
      const r = svg.getBoundingClientRect();
      for (let up = svg.parentElement; up && up !== root; up = up.parentElement) {
        if (getComputedStyle(up).overflowY === 'visible') continue;
        const c = up.getBoundingClientRect();
        if (r.bottom <= c.top || r.top >= c.bottom || r.right <= c.left || r.left >= c.right) svg.style.visibility = 'hidden';
      }
    }
  }, AT);
  await page.addStyleTag({ content: '.settings-content[data-page="appearance"] .settings-tabbed-page .settings-tabbed-page > .tab-bar-row { position: static; }' });
  await page.clock.runFor(3000);
  await page.waitForTimeout(150);
  await hide();
};
export const scenes = Object.fromEntries(Object.entries(all).map(([name, scene]) => [name, { ...scene, act: then(scene.act, tidy) }]));
