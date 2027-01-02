// The states of today's compose to match. `composeOpenMode: 'app'`: the made-up settings open it in a window of its own.
const TEMPLATES = [
  { id: 't1', name: 'Thanks', body: 'Thank you for your order, {first name}.', createdAt: 1 },
  { id: 't2', name: 'Opening hours', body: 'We are open from nine to five, Tuesday to Saturday, and on the first Sunday of the month.', createdAt: 2 },
];
const SIGNED = { '7f7d5d80-4bd3-4f67-9a1a-1d1c00100001': { enabled: true, text: 'Rowan\nPrime Cut Studio', html: '' } };
const inApp = { composeOpenMode: 'app' };
const modal = '[data-testid=compose-modal]';
const id = name => `[data-testid=${name}]`;
const press = (page, name) => page.locator(id(name)).first().click();
const open = async page => { await page.keyboard.press('c'); await page.waitForSelector(modal); };
const written = async (page, body = 'The new knives are here.') => {
  await open(page);
  await page.locator(id('compose-to')).fill('Kim Lee <kim@example.com>, sam@example.com, ');
  await page.locator(id('compose-subject')).fill('The new knives');
  await page.locator('.tiptap').click();
  await page.keyboard.type(body);
};
const mail = async (page, key) => {
  await page.locator('[data-testid=email-row]', { hasText: 'Sunday lunch at ours' }).click();
  await page.clock.runFor(3000);
  await page.locator('button', { hasText: key }).last().click();
  await page.waitForSelector(modal);
  await page.clock.runFor(2000);
};
const templates = async p => { await p.locator('[data-testid=open-settings]').first().click(); await p.clock.runFor(500); await p.locator('.settings-nav-item', { hasText: 'Templates' }).first().click(); };
const file = { name: 'prices.txt', mimeType: 'text/plain', buffer: Buffer.from('Ribeye 31, rump 24, flank 19 a kilo.') };
const picker = async page => { await open(page); await page.locator('[data-recipient-field=to] button').last().click(); };

// The demo's daemon has no scheduled mail: the store gets it as `scheduled.list` would have put it there.
const row = (n, status, to, subject, more) => ({ id: `s${n}`, accountId: '7f7d5d80-4bd3-4f67-9a1a-1d1c00100001', mailbox: 'Scheduled', uid: n, status, localTime: `2027-01-0${n + 4}T09:00`, tz: 'UTC', envelope: JSON.stringify({ to, subject }), ...more });
const ROWS = [row(1, 'queued', 'Kim Lee <kim@example.com>, sam@example.com, ', 'The new knives'), row(2, 'failed', 'ann@example.com', '', { lastError: 'E_SCHEDULED_NOT_EDITABLE: no' }), row(3, 'uncertain', 'bo@example.com', 'Opening hours'), row(4, 'sending', '', 'Price list')];
const scheduled = async (page, rows) => {
  await page.evaluate(rows => {
    const button = document.querySelector('[data-testid=sidebar-scheduled-btn]');
    let fiber = button[Object.keys(button).find(k => k.startsWith('__reactFiber'))];
    for (; fiber; fiber = fiber.return) {
      for (let hook = fiber.memoizedState; hook?.next !== undefined; hook = hook.next || {}) {
        const deps = Array.isArray(hook.memoizedState) ? hook.memoizedState[1] : null;
        for (const x of Array.isArray(deps) ? deps : []) {
          let state;
          try { state = typeof x === 'function' ? (/^\(\) ?=> ?\w+$/.test(String(x)) && x()) : x?.getState?.(); } catch { continue; }
          if (state?.suggestTz) { state.rows = rows; state.loadRows = async () => rows; return; }
        }
      }
    }
    throw new Error('no store of scheduled mail');
  }, rows);
  await press(page, 'sidebar-scheduled-btn');
  await page.waitForSelector('[data-testid=scheduled-folder-modal]');
};

const all = {
  'compose.scheduled.none': { at: id('scheduled-folder-modal'), settings: { sidebarHidden: {} }, act: async p => { await scheduled(p, []); } },
  'compose.scheduled.rows': { at: id('scheduled-folder-modal'), settings: { sidebarHidden: {} }, act: async p => { await scheduled(p, ROWS); } },
  'compose.window.new': { at: modal, settings: inApp, act: open },
  'compose.window.written': { at: modal, settings: inApp, act: async p => { await written(p); } },
  'compose.window.copies': { at: modal, settings: inApp, act: async p => {
    await written(p);
    await p.locator(id('compose-cc')).fill('not an address, ');
    await p.locator(id('compose-bcc')).fill('ann@example.com, bo@example.com, cy@example.com, di@example.com, ed@example.com, flo@example.com, ');
    await p.locator(id('compose-subject')).focus();
  } },
  'compose.window.signed': { at: modal, settings: { ...inApp, signatures: SIGNED }, act: open },
  'compose.window.files': { at: modal, settings: inApp, act: async p => { await written(p); await p.locator(id('compose-attach-input')).setInputFiles([file, { ...file, name: 'hours.txt' }]); await p.locator(id('compose-subject')).focus(); } },
  'compose.reply.original': { at: modal, settings: inApp, act: p => mail(p, 'Reply') },
  'compose.reply.quarter': { at: modal, settings: { ...inApp, composeContextSplit: 0.25 }, act: p => mail(p, 'Reply') },
  'compose.reply.alone': { at: modal, settings: { ...inApp, composeContextVisible: false }, act: p => mail(p, 'Reply') },
  'compose.forward.original': { at: modal, settings: inApp, act: p => mail(p, 'Forward') },
  'compose.from.open': { at: { 'compose.from.open': '[role=listbox]' }, settings: inApp, act: async p => { await open(p); await press(p, 'compose-from'); } },
  'compose.contacts.found': { at: '[data-recipient-field=to]', settings: inApp, act: async p => { await open(p); await p.locator(id('compose-to')).click(); await p.keyboard.type('jo'); } },
  'compose.contacts.picker': { at: '[data-recipient-field=to] .w-80', settings: inApp, act: picker },
  'compose.footer.templates': { at: `${id('compose-templates-btn')} + div`, settings: { ...inApp, emailTemplates: TEMPLATES }, act: async p => { await open(p); await press(p, 'compose-templates-btn'); } },
  'compose.footer.notemplates': { at: `${id('compose-templates-btn')} + div`, settings: inApp, act: async p => { await open(p); await press(p, 'compose-templates-btn'); } },
  'compose.footer.savetemplate': { at: `${id('compose-templates-btn')} + div`, settings: { ...inApp, emailTemplates: TEMPLATES }, act: async p => { await open(p); await press(p, 'compose-templates-btn'); await press(p, 'compose-template-save-as'); } },
  'compose.footer.remind': { at: id('compose-remind-panel'), settings: inApp, act: async p => { await open(p); await press(p, 'compose-remind-toggle'); } },
  'compose.footer.reminded': { at: '.compose-footer', settings: inApp, act: async p => { await open(p); await press(p, 'compose-remind-toggle'); await press(p, 'compose-remind-option-3'); } },
  'compose.later.in': { at: id('compose-schedule-panel'), settings: inApp, act: async p => { await open(p); await press(p, 'compose-schedule-toggle'); await press(p, 'compose-later-chip-180'); } },
  'compose.later.at': { at: id('compose-schedule-panel'), settings: inApp, act: async p => { await open(p); await press(p, 'compose-schedule-toggle'); await press(p, 'compose-later-tab-at'); await press(p, 'compose-schedule-preset-tomorrow'); } },
  'compose.later.armed': { at: '.compose-footer', settings: inApp, act: async p => { await open(p); await press(p, 'compose-schedule-toggle'); await press(p, 'compose-later-chip-60'); await press(p, 'compose-schedule-submit'); } },
  'compose.ask.discard': { at: id('compose-discard-dialog'), settings: inApp, act: async p => { await written(p); await press(p, 'compose-discard'); } },
  'compose.ask.attachment': { at: '[role=alertdialog]', settings: inApp, act: async p => { await written(p, 'The price list is attached.'); await press(p, 'compose-send'); } },
  'compose.error.nobody': { at: modal, settings: inApp, act: async p => { await open(p); await press(p, 'compose-send'); } },
  'compose.dock.two': { at: 'div:has(> [data-testid=compose-bubble])', settings: inApp, act: async p => { await written(p); await press(p, 'compose-minimize'); await p.clock.runFor(1000); await p.locator('button', { hasText: 'Compose' }).first().click(); await p.clock.runFor(1000); await p.locator(`${id('compose-subject')}:visible`).last().fill('Another one'); await p.locator(`${id('compose-minimize')}:visible`).last().click(); } },
  'compose.undo.toast': { at: id('undo-send-toast'), settings: { ...inApp, sendDelay: 30, undoSendEnabled: true, undoSendDelay: 30 }, act: async p => { await written(p); await press(p, 'compose-send'); } },
  'compose.templates.list': { at: id('settings-templates'), settings: { settingsAdvanced: true, emailTemplates: TEMPLATES }, act: async p => { await templates(p); } },
  'compose.templates.edit': { at: id('settings-templates'), settings: { settingsAdvanced: true, emailTemplates: TEMPLATES }, act: async p => { await templates(p); await p.locator('button[title="Edit template"]').first().click(); await p.waitForTimeout(600); } },
  'compose.templates.none': { at: id('settings-templates'), settings: { settingsAdvanced: true }, act: async p => { await templates(p); } },
};
// The pointer doesn't rest on what was pressed last: what it lies on has another ground.
const away = act => async page => { await act(page); await page.mouse.move(2, 2); };
export const scenes = Object.fromEntries(Object.entries(all).map(([name, scene]) => [name, { ...scene, act: away(scene.act) }]));
