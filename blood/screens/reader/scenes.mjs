// The states of today's reader, threads, chat and export that ours is compared with.
const row = (page, text) => page.locator('[data-testid=email-row]', { hasText: text }).first().click();
const MAIN = '[data-mail-reader]';
const LUNCH = 'Sunday lunch at ours';
const away = page => page.mouse.move(1000, 895);
// Chat's steps slide for 150 ms.
const still = async page => { await away(page); await page.clock.runFor(1500); await page.waitForTimeout(600); await page.clock.runFor(1500); };
const open = text => async page => { await row(page, text); await away(page); };
const press = where => async page => { await page.locator(where).first().click(); await away(page); };
const after = (text, ...then) => async page => { await row(page, text); for (const one of then) await one(page); await away(page); };
const named = name => page => page.locator(MAIN).getByRole('button', { name, exact: true }).first().click();
const chat = { viewStyle: 'chat' };
export const scenes = {
  'reader.none.rest': { at: MAIN, fresh: true },
  'reader.html.open': { at: MAIN, act: open(LUNCH) },
  'reader.details.open': { at: MAIN, act: press(`${MAIN} [data-testid=header-toggle]`) },
  'reader.source.open': { at: MAIN, act: async page => { await page.locator(`${MAIN} button`, { hasText: /view source/i }).first().click(); await away(page); } },
  'reader.insights.open': { at: MAIN, fresh: true, act: after(LUNCH, press(`${MAIN} [data-testid=sender-insights-toggle]`)) },
  'reader.sender.open': { at: '[role=dialog]:has([data-testid=popover-address])', fresh: true, act: after('Please confirm your', press(`${MAIN} [data-testid=sender-header] button`)) },
  'reader.warning.open': { at: MAIN, fresh: true, act: open('Please confirm your') },
  'reader.link.open': { at: MAIN, act: open('Your new statement is available') },
  'reader.more.open': { at: '.desk-sheet', size: [1000, 700], act: after(LUNCH, press(`${MAIN} .email-action-bar button[aria-haspopup]:not([data-action])`)) },
  'reader.move.open': { at: '[data-testid=move-to-folder-dropdown]', fresh: true, act: after(LUNCH, named('Move')) },
  'reader.delete.ask': { at: '[role=alertdialog]', fresh: true, act: after(LUNCH, named('Delete')) },
  'reader.held.open': { at: MAIN, settings: { holdExternalContent: true }, act: open('Northstar Review') },
  'reader.newsletter.open': { at: MAIN, fresh: true, act: open('Northstar Review') },
  'reader.narrow.open': { at: MAIN, size: [1000, 700], act: after(LUNCH) },
  'thread.timeline.open': { at: MAIN, fresh: true, act: open('Rack & Rind') },
  'thread.select.open': { at: MAIN, act: page => page.getByRole('button', { name: 'Select emails in thread' }).click() },
  'thread.compact.open': { at: MAIN, settings: { threadReaderLayout: 'compact' }, act: open('Rack & Rind') },
  'thread.split.open': { at: MAIN, settings: { threadReaderLayout: 'split' }, act: open('Rack & Rind') },
  'thread.menu.open': { at: '.desk-sheet', fresh: true, act: async page => { await row(page, 'Rack & Rind'); await page.getByRole('button', { name: 'Thread options' }).click(); await away(page); } },
  'file.look.open': { at: '[role=dialog]', fresh: true, act: async page => { await row(page, 'Rack & Rind'); await page.locator('[data-testid=attachment-preview]').first().click(); await away(page); } },
  'export.mail.open': { at: '[role=dialog]', fresh: true, act: after(LUNCH, named('Export')) },
  'chat.senders.rest': { at: 'main, [data-testid=chat-view]', settings: chat, ready: '.app-shell, [data-testid=sidebar], nav' },
  'chat.topics.open': { at: '[data-testid=chat-view]', act: async page => { await page.locator('[data-testid=sender-row]', { hasText: 'Nell Okafor' }).first().click(); await still(page); } },
  'chat.bubbles.open': { at: '[data-testid=chat-view]', act: async page => { await page.locator('[data-testid=chat-view] [role=row], [data-testid=chat-view] [role=option]', { hasText: 'Brand refresh' }).first().click(); await still(page); } },
};
