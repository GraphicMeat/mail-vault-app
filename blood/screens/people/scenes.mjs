// The states of today's contacts, insights, notes, settings pages, code bubbles and focus session. What the helper
// program says in a state beyond the made-up mail stands in made.json, by the state's name; an answer may be meant for
// one parameter only ("people.get?id=p1"), and the name of another state stands for its answers.
// samples/checkpeople reads the same file.
import { readFileSync } from 'node:fs';
const made = JSON.parse(readFileSync(new URL('made.json', import.meta.url), 'utf8'));
const answersOf = name => { const a = made[name]?.answers || {}; return typeof a === 'string' ? answersOf(a) : a; };
const shown = { sidebarHidden: { insights: false, notes: false, contacts: false, views: false } };
const PAGE = ':is(.settings-content > .settings-form, .settings-content > section)', DIALOG = '.mail-dialog:not(.settings-window)';

// Runs in the page: this state's answers stand before those of the made-up helper program.
const stand = ([answers, refuse]) => {
  let n = 0;
  // Cleanup asks again every three seconds for ever, so the page would never come to rest.
  const every = globalThis.setInterval;
  globalThis.setInterval = (f, ms, ...more) => (ms === 3000 ? 0 : every(f, ms, ...more));
  crypto.randomUUID = () => `made-${++n}`;
  const wrap = app => {
    const backend = app.backend, real = backend.invoke;
    const has = (of, method, params) => [...Object.entries(params || {}).map(([k, v]) => `${method}?${k}=${v}`), method].find(k => k in of);
    const invoke = (command, args = {}) => {
      const method = command === 'daemon_rpc' ? args.method : command, params = (command === 'daemon_rpc' ? args.params : args) ?? {};
      const note = () => __calls.push(JSON.parse(JSON.stringify({ via: command === 'daemon_rpc' ? 'daemon' : 'shell', method, params })));
      if (method in refuse) { note(); return Promise.reject(new Error(refuse[method])); }
      const key = has(answers, method, params);
      if (!key) return real(command, args).then(r => (method === 'sync.events' && globalThis.__news ? globalThis.__news(r) : r));
      note();
      return Promise.resolve(JSON.parse(JSON.stringify(answers[key])));
    };
    backend.invoke = invoke;
    if (globalThis.__TAURI__) __TAURI__.core.invoke = invoke;
    return app;
  };
  if (globalThis.__MAILVAULT_DEMO__) { wrap(__MAILVAULT_DEMO__); return; }
  let app;
  Object.defineProperty(globalThis, '__MAILVAULT_DEMO__', { configurable: true, get: () => app, set: v => { app = wrap(v); } });
};
const STILL = '*,*::before,*::after{transition:none!important;animation:none!important;caret-color:transparent!important}';
const wait = async (page, ms = 1000) => { await page.clock.runFor(ms); await page.waitForTimeout(100); await page.clock.runFor(ms); };
const press = async (page, where, text, more = {}) => {
  let found = false;
  for (let i = 0; i < 20 && !found; i++) {
    if (i) await wait(page, 100);
    found = await page.evaluate(([where, text, more]) => {
      const all = [...document.querySelectorAll(where)], said = b => b.textContent.trim().toLowerCase();
      const el = text ? all.findLast(b => said(b) === text.toLowerCase()) || all.find(b => said(b).startsWith(text.toLowerCase())) || all.find(b => said(b).includes(text.toLowerCase())) : all[0];
      if (!el) return false;
      if (more.menu) { const r = el.getBoundingClientRect(); el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.x + 8, clientY: r.y + 8 })); } else el.click();
      return true;
    }, [where, text, more]);
  }
  if (!found) throw new Error(`no ${where} ${text || ''}`);
  await wait(page, 300);
};
const id = name => `[data-testid="${name}"]`;
const rest = async page => { await page.evaluate(() => document.activeElement?.blur()); await page.mouse.move(2, 2); };
const settings = async (page, nav) => {
  await page.evaluate(() => [...document.querySelectorAll('button')].find(b => /^settings/i.test(b.getAttribute('aria-label') || b.title || ''))?.click());
  await wait(page, 500);
  if (page.viewportSize().height > 900) await page.evaluate(h => { const s = document.querySelector('.settings-window').style; s.setProperty('height', `${h}px`, 'important'); s.setProperty('max-height', 'none', 'important'); }, page.viewportSize().height - 60);
  await press(page, '.settings-nav-item', nav);
};
/** `at` is read after `presses`; `then` is the last thing done; `early`: the window asks for it when it starts. */
const scene = (name, at, presses, { then, nav, size, early, settings: more } = {}) => [name, {
  at, ...(size ? { size } : {}), settings: { ...shown, ...(nav ? { settingsAdvanced: true } : {}), ...more, ...made[name]?.settings },
  act: async page => {
    const own = [answersOf(name), made[name]?.refuse || {}];
    if (early) {
      await page.addInitScript(stand, own);
      await page.reload();
      await page.addStyleTag({ content: STILL });
      await page.waitForSelector('[data-testid=email-row]');
      await wait(page, 2000);
      await page.evaluate(() => { __calls.length = 0; });
    } else await page.evaluate(stand, own);
    if (nav) await settings(page, nav);
    await wait(page);
    for (const one of presses) await press(page, ...one);
    await then?.(page);
    await wait(page);
    await rest(page);
  },
}];
const typed = (where, text) => async page => { await page.locator(where).fill(text); await wait(page, 500); };
const people = [[id('open-contacts')]], ana = [...people, [id('contact-row-p1')]], details = [...ana, ['[data-testid=person-card] *', 'Details']];
const tab = name => [...people, [id(`contacts-tab-${name}`)]];
const insights = [[id('open-insights')]], board = [[id('open-notes')]];
const VIEW = id('contacts-view'), CHARTS = id('insights-page'), BOARD = id('notes-board'), TALL = [1440, 2400], FULL = [1440, 2000];
const timer = [[id('focus-button')]], foot = { sidebarFooter: true };
const start = async page => { await press(page, id('focus-scene-none')); await press(page, id('focus-start')); };
// A code comes with the notices of the change poll.
const code = async page => {
  await page.evaluate(() => {
    const accountId = __MAILVAULT_DEMO__.accounts[0].id;
    __news = r => { __news = null; return { ...r, gen: (r.gen || 0) + 1, changes: [{ accountId, mailbox: 'INBOX', sourceRef: 'made' }],
      notifications: [{ id: 'made', sourceRef: 'made', instanceId: r.instanceId, accountId, mailbox: 'INBOX', from: 'Cleaver Cloud', presentation: { kind: 'singlePrivate', data: { subject: 'Your code' } }, codeReady: { uid: 201, code: '481203' } }] }; };
  });
  await wait(page, 30000);
  // What the whole window asks for new mail isn't the bubble's.
  await page.evaluate(() => { __calls.length = 0; });
};
const AUTO = { nav: 'Auto Tags', size: TALL, early: true }, ai = { nav: 'AI', size: TALL }, unsub = { nav: 'Unsubscribe', size: TALL }, clean = { nav: 'Email Cleanup' };

// What a closed part holds has a place in the page but is not seen, so the reader must not see it either.
const shut = page => page.addStyleTag({ content: '[hidden]{display:none!important}' });
const EDIT = ['.auto-tag-rule button[title=Edit]'], NARROW = ['.settings-editor-details .review-summary', 'Narrow it down'], MORE = ['.settings-editor-details .review-summary', 'Advanced options'];

export const scenes = Object.fromEntries([
  scene('contacts.list.rest', VIEW, people),
  scene('contacts.list.none', VIEW, people),
  scene('contacts.person.mail', VIEW, ana),
  scene('contacts.person.details', VIEW, details),
  scene('contacts.person.activity', VIEW, [...ana, ['[data-testid=person-card] *', 'Activity']]),
  scene('contacts.card.quiet', VIEW, ana),
  scene('contacts.card.new', VIEW, [...people, [id('contacts-new')]]),
  scene('contacts.senders.list', VIEW, tab('senders')),
  scene('contacts.senders.open', VIEW, [...tab('senders'), [id('sender-row-news@cleavercloud.example')]]),
  scene('contacts.senders.none', VIEW, tab('senders')),
  scene('contacts.review.list', VIEW, [...people, [id('contacts-review-tab')]]),
  scene('contacts.review.none', VIEW, [...people, [id('contacts-review-tab')]]),
  scene('contacts.email.open', VIEW, [['[data-testid=email-row]'], ...people]),
  scene('contacts.merge.pair', DIALOG, [...details, [id('proposal-merge-p3')]]),
  scene('contacts.merge.pick', DIALOG, [...details, [id('person-merge')]]),
  scene('contacts.delete.ask', DIALOG, [...details, [id('person-delete')]]),
  scene('insights.map.rest', CHARTS, insights, { size: FULL }),
  scene('insights.map.sender', CHARTS, [...insights, ['.insights-sender-rows button']], { size: FULL }),
  scene('insights.timeline.week', CHARTS, [...insights, [id('insights-tab-timeline')]], { size: FULL }),
  scene('insights.timeline.message', CHARTS, [...insights, [id('insights-tab-timeline')]], { size: FULL, then: async page => { await page.locator('.insights-timeline select').first().selectOption('message'); } }),
  scene('insights.activity.rest', CHARTS, [...insights, [id('insights-tab-activity')]], { size: FULL }),
  scene('insights.activity.day', CHARTS, [...insights, [id('insights-tab-activity')], ['.insights-chart button[aria-label^="1 January 2027"]']], { size: FULL }),
  scene('insights.range.custom', CHARTS, [...insights, [id('insights-range-preset')], ['[role=option]', 'Custom']], { size: FULL }),
  scene('insights.range.calendar', '.review-calendar', [...insights, [id('insights-range-preset')], ['[role=option]', 'Custom'], ['.review-date-field button']], { size: FULL }),
  scene('insights.reader.list', '.insights-message-list', [...insights, ['.insights-sender-rows button'], [id('insights-match')]], { size: FULL }),
  scene('insights.reader.close', '.insights-detail > button', [...insights, ['.insights-sender-rows button'], [id('insights-match')]], { size: FULL }),
  scene('notes.board.rest', BOARD, board),
  scene('notes.board.none', BOARD, board),
  scene('notes.board.failed', BOARD, board),
  scene('notes.board.filter', BOARD, board, { then: typed(id('notes-filter'), 'zzz') }),
  scene('notes.reader.columns', id('notes-columns'), [...board, [id('note-card')]]),
  scene('notes.reader.bar', `${id('notes-reader')} > div`, [...board, [id('note-card')]]),
  scene('notes.board.off', BOARD, [...board, [id('notes-account-7f7d5d80-4bd3-4f67-9a1a-1d1c00100001')]]),
  scene('notes.menu.open', id('notes-account-menu'), [...board, ['[data-testid^=notes-account-7f]', '', { menu: true }]]),
  scene('notes.delete.ask', DIALOG, [...board, [id('note-delete')]]),
  scene('tags.page.rest', PAGE, [], AUTO),
  scene('tags.page.none', PAGE, [], AUTO),
  scene('tags.editor.new', PAGE, [[`${PAGE} button`, 'New rule']], { ...AUTO, then: shut }),
  scene('tags.editor.edit', PAGE, [EDIT, NARROW, MORE], { ...AUTO, then: async page => { await wait(page, 2000); await shut(page); } }),
  scene('tags.remote.ask', DIALOG, [EDIT, MORE, [id('auto-tag-allow-remote')]], AUTO),
  scene('ai.page.off', PAGE, [], ai),
  scene('ai.page.on', PAGE, [], ai),
  scene('ai.page.checked', PAGE, [[`${PAGE} button`, 'Check status']], ai),
  scene('ai.test.ask', DIALOG, [[`${PAGE} button`, 'Send test message']], ai),
  scene('unsub.page.rest', PAGE, [], unsub),
  scene('unsub.page.one', PAGE, [['[data-scope^="7f"]']], unsub),
  scene('unsub.page.none', PAGE, [], unsub),
  scene('unsub.confirm.ask', DIALOG, [[id('unsubscribe-sender')]], unsub),
  scene('cleanup.list.rest', '.settings-content', [], clean),
  scene('cleanup.list.picked', '.settings-content', [['[data-testid=cleanup-summary] button']], clean),
  scene('cleanup.delete.ask', DIALOG, [['[data-testid=cleanup-summary] button'], ['.settings-content button', 'Delete (2)']], clean),
  scene('cleanup.category.menu', '[role=menu]', [['.settings-content [role=button] .relative button']], clean),
  scene('cleanup.preview.open', '.settings-content', [['.settings-content [role=button]', 'Ana Brandt']], clean),
  scene('cleanup.page.none', '.settings-content', [], clean),
  scene('cleanup.page.other', '.settings-content', [], clean),
  scene('cleanup.page.running', '.settings-content', [], clean),
  scene('cleanup.page.free', '.settings-content', [], clean),
  scene('codes.bubble.rest', id('code-bubble'), [], { then: code }),
  scene('focus.dialog.rest', DIALOG, timer, { settings: foot }),
  scene('focus.dialog.free', DIALOG, timer, { settings: foot }),
  scene('focus.lock.rest', id('focus-lock'), timer, { settings: foot, then: start }),
  scene('focus.lock.ask', id('focus-lock'), timer, { settings: foot, then: async page => { await start(page); await press(page, id('focus-unlock-early')); } }),
  scene('focus.early.told', DIALOG, timer, { settings: foot, then: async page => { await start(page); await press(page, id('focus-unlock-early')); await press(page, id('focus-unlock-confirm')); } }),
]);
