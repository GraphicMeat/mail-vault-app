// Today's states of search, explorer and views: TODAY_PORT=5301 TODAY_OUT=/tmp/find/today node checker/today-scenes.mjs screens/find/scenes.mjs
const panel = '#mail-search-panel';
const open = async page => { await page.click('[data-testid=mail-search-toggle]'); };
const type = async (page, words) => { await page.fill('[data-testid=mail-search-input]', words); };
const run = async (page, words) => { await open(page); await type(page, words); await page.press('[data-testid=mail-search-input]', 'Enter'); await page.press('[data-testid=mail-search-input]', 'Enter'); };

const explorer = async page => {
  await page.click('[aria-label="Filters and view"]'); await page.click('[role=dialog] button:has-text("List")');
  await page.click('[role=dialog] button:has-text("Explorer")'); await page.click('[role=dialog] button:has-text("emails")');
};

/** The whole page at once, past the height a settings window has. */
const tall = page => page.evaluate(() => {
  for (let at = document.querySelector('[data-testid=settings-content]'); at !== document.body; at = at.parentElement) {
    if (at.getBoundingClientRect().height < 3100) { at.style.setProperty('max-height', 'none', 'important'); at.style.setProperty('height', at.dataset.testid === 'settings-content' ? '2900px' : '3100px', 'important'); }
  }
});

/** Today's made-up daemon has no words of a mail: these stand in, put into the page as it is read again. */
const WORDS = {
  'views.keywords': { available: true, keywords: [['PC-2041', 'identifier', 'body'], ['RW-118', 'identifier', 'attachment'], ['12 Harbour Lane', 'phrase', 'body'], ['proof', 'word', 'body'], ['binding', 'word', 'body'], ['grayscale', 'word', 'body'], ['endpapers', 'word', 'attachment']].map(([term, kind, source]) => ({ term, kind, source, tf: 2, df: 3 })) },
  'views.senders': { available: true, senders: [{ address: 'ann@example.com', name: 'Ann Reed', count: 12 }, { address: 'bills@example.com', name: '', count: 7 }, { address: 'me@example.com', name: 'Me', count: 3, own: true }] },
  'views.keyword_detail': { available: true, total: 9, senders: [{ address: 'ann@example.com', name: 'Ann Reed', count: 6 }, { address: 'bills@example.com', name: '', count: 3 }], subjects: [{ subject: 'Second proof of the cover', count: 4 }, { subject: 'Binding samples', count: 2 }] },
};
const builder = async page => {
  await page.route('**/*.js', async route => {
    const answer = await route.fetch(), text = await answer.text();
    await route.fulfill({ response: answer, body: text.replace("    switch (method) {\n      case \"fields.list\":", m => `    const words = ${JSON.stringify(WORDS)}[method]; if (words) return words;\n${m}`) });
  });
  await page.reload();
  await page.waitForSelector('[data-testid=email-row]');
  await page.clock.runFor(3000);
  await page.click('[data-testid=email-row] >> nth=1');
  await page.clock.runFor(3000);
  await page.click('[data-testid=view-builder-toggle]');
  await page.clock.runFor(3000);
};
const PANEL = '[data-testid=view-builder-panel]', CHIP = `${PANEL} label`;
/** The middle of the first one with these words (the chips are labels). */
const middle = async (page, where, text = '') => {
  for (let i = 0; i < 40; i++) {
    const at = await page.evaluate(([w, t]) => { const r = [...document.querySelectorAll(w)].find(e => e.textContent.includes(t))?.getBoundingClientRect(); return r && { x: r.x + r.width / 2, y: r.y + r.height / 2 }; }, [where, text]);
    if (at) return at;
    await page.clock.runFor(200); await page.waitForTimeout(50);
  }
  throw new Error(`nothing matches ${where} ${text}`);
};
const press = async (page, where, text) => { const { x, y } = await middle(page, where, text); await page.mouse.click(x, y); await page.clock.runFor(100); await page.mouse.move(5, 5); await page.clock.runFor(1000); };
export const scenes = {
  'search.empty.rest': { fresh: true, act: open, at: panel },
  'search.typed.rest': { act: page => type(page, 'pro'), at: panel },
  'search.results.rest': { fresh: true, act: page => run(page, 'proof'), at: panel },
  'search.filters.rest': { act: page => page.click('[data-testid=search-filters-toggle]'), at: '[data-filter-sheet]' },
  'search.tags.rest': { fresh: true, act: async page => { await open(page); await page.click('[data-testid=search-tags-button]'); }, at: '[role=dialog]' },
  'search.recent.rest': { fresh: true, act: async page => { await run(page, 'proof'); await page.click('[data-testid=search-history-button]'); }, at: '[role=dialog]' },
  'search.help.rest': { fresh: true, act: async page => { await open(page); await page.click('[data-testid=search-operators-help]'); }, at: '[role=dialog]' },
  'search.save.rest': { fresh: true, act: async page => { await run(page, 'proof'); await page.click('[data-testid=save-search-as-view]'); await page.mouse.move(700, 600); }, at: panel },
  'search.slash.rest': { fresh: true, act: async page => { await open(page); await type(page, '/'); }, at: '.review-suggestions' },
  'search.calendar.rest': { fresh: true, act: async page => { await open(page); await page.click('[data-testid=search-filters-toggle]'); await page.click('.search-date-presets button >> nth=1'); await page.click('.search-date-button >> nth=0 >> button >> nth=0'); await page.mouse.move(100, 600); }, at: '[data-filter-sheet]' },
  'search.filtered.rest': { act: async page => { await page.click('[data-filter-sheet] label:has-text("Has attachments")'); await page.click('[role=dialog] .desk-primary'); await page.mouse.move(700, 600); }, at: panel },
  'search.details.rest': { fresh: true, act: async page => { await run(page, 'proof'); await page.click('[data-testid=search-count]'); await page.mouse.move(700, 600); }, at: panel },
  'explorer.groups.rest': { fresh: true, act: explorer, at: '[data-testid=explorer-view]' },
  'explorer.options.rest': { act: page => page.click('[data-testid=explorer-view] [aria-label="More"]').then(() => page.mouse.move(900, 600)), at: '[data-testid=explorer-view]' },
  'views.page.rest': { fresh: true, act: page => page.click('[data-testid=view-edit]'), at: '[data-testid=settings-content]' },
  'views.whole.rest': { size: [1440, 3200], act: async page => { await page.click('[data-testid=view-edit]'); await page.click('[data-testid=views-row-demo-invoices] >> text=Invoices'); await tall(page); await page.mouse.move(5, 5); await page.clock.runFor(600); }, at: '[data-testid=settings-content]' },
  'views.editor.rest': { fresh: true, act: async page => { await page.click('[data-testid=view-edit]'); await page.click('[data-testid=views-row-demo-invoices] >> text=Invoices'); }, at: '[data-testid=settings-content]' },
  'builder.none.rest': { fresh: true, act: async page => { await page.click('[data-testid=email-row] >> nth=1'); await page.clock.runFor(3000); await page.click('[data-testid=view-builder-toggle]'); await page.mouse.move(5, 5); }, at: PANEL },
  'builder.words.rest': { fresh: true, act: async page => { await builder(page); await page.mouse.move(5, 5); }, at: PANEL },
  'builder.picked.rest': { fresh: true, act: async page => {
    await builder(page);
    for (const [where, text] of [[CHIP, 'proof'], [`${CHIP}:nth-child(2)`, 'brineandboard'], ['[data-testid=view-builder-target]'], ['[role=option]', 'Travel'], ['[data-testid=view-builder-show-senders]'], ['[data-testid=view-builder-who-1-block]'], ['[data-testid=view-builder-add]']]) await press(page, where, text);
    await page.mouse.move(5, 5);
  }, at: PANEL },
  'builder.ticked.rest': { fresh: true, act: async page => { await builder(page); await press(page, CHIP, 'proof'); await press(page, CHIP, 'endpapers'); await press(page, `${CHIP}:nth-child(2)`, 'brineandboard'); }, at: PANEL },
  'builder.card.rest': { fresh: true, act: async page => { await builder(page); const { x, y } = await middle(page, CHIP, 'binding'); await page.mouse.move(x - 3, y); await page.mouse.move(x, y); await page.clock.runFor(400); await page.waitForTimeout(200); await page.clock.runFor(1000); await page.waitForSelector('[data-testid=keyword-hovercard-subject]'); }, at: '[data-testid=keyword-hovercard]' },
};
