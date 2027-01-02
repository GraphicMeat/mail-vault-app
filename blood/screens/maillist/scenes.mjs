// Today's list in the states this package draws. Run: node checker/today-scenes.mjs screens/maillist/scenes.mjs
const list = '.mail-list', menu = { act: 1 };
const label = name => `button[aria-label="${name}"]`;
const click = where => page => page.click(where);
const row = n => page => page.locator('[data-testid=email-row]').nth(n).click();
const sheet = name => ({ at: 'dialog.desk-sheet', fresh: true, act: async page => { await click(label('Filters and view'))(page); await page.click(`dialog.desk-sheet .desk-row:has-text("${name}")`); await page.mouse.move(900, 450); } });
const set = (settings, rest = {}) => ({ at: list, settings, ...rest });

// Kept emails of the made-up accounts: one alone, three of one sender, one with a long subject, one of an account that is gone.
const account = n => `7f7d5d80-4bd3-4f67-9a1a-1d1c0010000${n}`;
const held = (n, uid, name, address, subject, accountId = account(1)) => ({ accountId, mailbox: 'INBOX', uid, keptAt: 1799000000000 - n * 1000, messageId: null, subject, sender: { name, address } });
const kept = [
  held(1, 1, 'Ada Byrne', 'ada@print.example', 'Proofs for the spring catalogue'),
  held(2, 2, 'Northwind Travel', 'trips@northwind.example', 'Your booking to Lisbon'),
  held(3, 3, 'Northwind Travel', 'trips@northwind.example', 'Seat change on the way back', account(2)),
  held(4, 4, 'Northwind Travel', 'trips@northwind.example', ''),
  held(5, 5, '', 'billing@studio-supplies.example', 'Invoice 2041 for the paper, the ink and the two replacement blades you asked about'),
  held(6, 6, 'Gone Person', 'gone@old.example', 'Not shown', 'removed-account'),
];
const dock = (more, act, at = '[data-testid=keep-dock]') => ({ at, settings: { keep: { items: kept, dock: { side: 'right', top: 0.6 }, ...more } }, act });
const pill = n => page => page.locator('[data-testid=keep-bubble]').nth(n);

export const scenes = {
  'list.all.rest': { at: list },
  'list.all.hover': { at: list, act: page => page.locator('[data-testid=email-row]').nth(2).hover() },
  'list.all.open': { at: list, act: row(0) },
  'list.all.filters': { at: list, fresh: true, act: click(label('Filters and view')) },
  'list.all.menu': { at: { 'list.all.menu': list, 'wheel.row.rest': '.quick-actions-radial' }, fresh: true, act: page => page.locator('[data-testid=email-row]').nth(2).click({ button: 'right' }) },
  'list.select.none': { at: list, fresh: true, act: click(label('Select messages')) },
  'list.select.two': { at: { 'list.select.two': list, 'bar.two.rest': '[data-testid=selection-action-bar]' }, act: async page => { for (const n of [1, 2]) await row(n)(page); } },
  'list.swipe.rest': { at: list, fresh: true, act: async page => { await page.locator('[data-testid=email-row]').nth(2).hover(); await page.mouse.wheel(40, 0); } },
  'sheet.date.rest': { at: 'dialog.desk-sheet', fresh: true, act: async page => { await click(label('Select messages'))(page); await page.click('button:has-text("By date")'); } },
  'sheet.recent.rest': { at: 'dialog.desk-sheet', fresh: true, act: async page => { await click(label('Select messages'))(page); await page.click('button:has-text("By date")'); await page.click('dialog.desk-sheet button:has-text("Recent")'); } },
  'sheet.storage.rest': { at: 'dialog.desk-sheet', fresh: true, act: click('.desk-storage') },
  'sheet.location.rest': sheet('Location'),
  'sheet.view.rest': sheet('View'),
  'sheet.hide.rest': sheet('Hide'),
  'list.empty.rest': { at: list, fresh: true, act: async page => { await click(label('Filters and view'))(page); for (const n of ['Unread', 'Starred', 'With attachments']) await page.click(`dialog.desk-sheet [role=switch]:has-text("${n}")`); await page.click('dialog.desk-sheet .desk-primary'); } },
  'sheet.filters.rest': { at: 'dialog.desk-sheet', fresh: true, act: click(label('Filters and view')) },
  'list.unread.rest': { at: list, act: async page => { await page.click('dialog.desk-sheet [role=switch]:has-text("Unread")'); await page.click('dialog.desk-sheet .desk-primary'); } },
  'list.preview0.rest': set({ listPreviewLines: 0 }),
  'list.preview1.rest': set({ listPreviewLines: 1 }),
  'list.dense.rest': set({ listDensity: 'compact' }),
  'list.flat.rest': set({ threadMode: 'flat' }),
  'list.sender.rest': set({ emailListGrouping: 'sender' }, { ready: '[data-testid=sender-group-row]' }),
  'list.sender.open': { at: list, act: page => page.locator('[data-testid=sender-group-row]').first().click() },
  'list.timeline.rest': set({ listTimelineVisible: true }),
  'list.bar.rest': set({ accountRowMarks: { tint: false, bar: true, sidebar: false } }),
  'keep.dock.rest': dock(),
  'keep.dock.hover': dock({}, page => pill(0)(page).hover()),
  'keep.dock.peek': dock({}, page => pill(1)(page).hover()),
  'keep.dock.row': dock({}, async page => { await pill(1)(page).hover(); await page.locator('[data-testid=keep-row]').nth(1).hover(); }),
  'keep.dock.open': dock({}, async page => { await pill(1)(page).click(); await page.mouse.move(700, 100); }),
  'keep.dock.left': dock({ dock: { side: 'left', top: 0.1 } }, async page => { await pill(1)(page).click(); await page.mouse.move(700, 100); }),
  'keep.dock.flip': dock({ dock: { side: 'right', top: 0.72 } }, async page => { await pill(1)(page).click(); await page.mouse.move(700, 100); }),
};
