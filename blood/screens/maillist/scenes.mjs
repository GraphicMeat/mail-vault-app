// Today's list in the states this package draws. Run: node checker/today-scenes.mjs screens/maillist/scenes.mjs
const list = '.mail-list', menu = { act: 1 };
const label = name => `button[aria-label="${name}"]`;
const click = where => page => page.click(where);
const row = n => page => page.locator('[data-testid=email-row]').nth(n).click();
const sheet = name => ({ at: 'dialog.desk-sheet', fresh: true, act: async page => { await click(label('Filters and view'))(page); await page.click(`dialog.desk-sheet .desk-row:has-text("${name}")`); await page.mouse.move(900, 450); } });
const set = (settings, rest = {}) => ({ at: list, settings, ...rest });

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
};
