// The states of today's storage, backup, time capsule, portable and migration pages, and of their banners, chips and
// dialogs. What the helper program (or the app's shell) says in a state beyond the made-up mail stands in made.json,
// by the state's name: samples/checkstorage reads the same file.
import { readFileSync } from 'node:fs';
const made = JSON.parse(readFileSync(new URL('made.json', import.meta.url), 'utf8'));
const FORM = '.settings-content .settings-form .settings-form, .settings-content > .settings-form';
const PAGE = '.settings-content';
const BACKUP = '.settings-content .settings-tabbed-page';
const SIMPLE = '.settings-content > .regular-settings';
const DIALOG = '.mail-dialog:not(.settings-window)';

// Gives the answers of made.json to this state's calls, and keeps them for answers.json.
const answers = async (page, name) => {
  const { answers = {}, refuse = {} } = made[name] || {};
  await page.evaluate(([answers, refuse]) => {
    globalThis.__answers = answers; globalThis.__refuse = refuse;
    if (globalThis.__wrapped) return;
    globalThis.__wrapped = true;
    const SHELL = ['vault_get_status', 'get_transfer_stats', 'backup_get_external_location', 'backup_status', 'get_migration_state', 'portable.status', 'backup.records.get'];
    const backend = __MAILVAULT_DEMO__.backend, real = backend.invoke;
    const invoke = (command, args = {}) => {
      const daemon = command === 'daemon_rpc', method = daemon ? args.method : command === 'records_call' ? args.method : command, params = (daemon || command === 'records_call' ? args.params : args) ?? {};
      if (__refuse[method]) { __calls.push({ via: daemon ? 'daemon' : 'shell', method, params: JSON.parse(JSON.stringify(params)) }); return Promise.reject(__refuse[method]); }
      if (!(method in __answers)) return Promise.resolve(real(command, args)).then(result => {
        // What the shell says is kept too: our screen asks the daemon, or its own shell, the same.
        if (!daemon && SHELL.includes(method)) __told.push({ method, params: JSON.parse(JSON.stringify(params)), result: JSON.parse(JSON.stringify(result ?? null)) });
        return result;
      });
      __calls.push(JSON.parse(JSON.stringify({ via: daemon ? 'daemon' : 'shell', method, params })));
      const result = JSON.parse(JSON.stringify(__answers[method]));
      return Promise.resolve(result);
    };
    backend.invoke = invoke; __TAURI__.core.invoke = invoke;
  }, [answers, refuse]);
};
const wait = async (page, ms = 1200) => { await page.clock.runFor(ms); await page.waitForTimeout(120); await page.clock.runFor(ms); };
const press = async (page, where, text) => {
  let found = false;
  for (let i = 0; i < 20 && !found; i++) {
    if (i) await wait(page, 100);
    found = await page.evaluate(([where, text]) => {
      const all = [...document.querySelectorAll(where)].filter(b => !text || b.textContent.trim().toLowerCase().includes(text.toLowerCase()) || b.getAttribute('aria-label') === text);
      all[0]?.click(); return !!all[0];
    }, [where, text]);
  }
  if (!found) throw new Error(`no ${where} ${text || ''}`);
  await wait(page, 400);
};
const tell = async (page, name) => {
  for (const [event, payload] of made[name]?.events || []) { await page.evaluate(([event, payload]) => __TAURI__.core.invoke('demo_emit_event', { event, payload }), [event, payload]); await wait(page, 300); }
};
const open = async (page, nav, tab, tall) => {
  await page.evaluate(() => [...document.querySelectorAll('button')].find(b => /^settings/i.test(b.getAttribute('aria-label') || b.title || ''))?.click());
  // The window's height is capped; a taller one shows a whole page, which then is read at once. Widths stay today's.
  await wait(page, 600);
  await press(page, '.settings-nav-item', nav);
  if (tall) await page.evaluate(tall => { const s = document.querySelector('.settings-window').style; s.setProperty('height', `${tall}px`, 'important'); s.setProperty('max-height', 'none', 'important'); }, tall);
  if (tab) await press(page, '.settings-content [role=tab], .settings-content button', tab);
  await page.evaluate(() => document.activeElement?.blur());
  await page.mouse.move(2, 2);
};
const rest = async page => { await page.evaluate(() => document.activeElement?.blur()); await page.mouse.move(2, 2); };
const TALL = [1440, 3200];
const scene = (name, at, nav, tab, more = {}) => [name, {
  at, size: more.size || TALL, settings: { settingsAdvanced: true, ...made[name]?.settings },
  act: async page => {
    await answers(page, name);
    if (nav) await open(page, nav, tab, more.size?.[1] === 900 ? 0 : (more.size || TALL)[1] - 100);
    await wait(page);
    await more.watch?.(page);
    await tell(page, name);
    await wait(page);
    for (const [where, text] of more.press || []) await press(page, where, text);
    await more.then?.(page);
    await rest(page);
  },
}];
const card = '[data-testid=backup-account-card] button';
// The app's main window watches the schedule; this demo has no such window. Asking for a backup makes the service look,
// and it keeps what it saw. Only the calls of the page itself stay: the press and the second look at the tab are ours.
const watch = running => async page => {
  const before = await page.evaluate(running => {
    const view = __answers['backup.schedule.get'], id = __answers.first;
    crypto.randomUUID = () => 'made';
    __answers['backup.run_now'] = null;
    if (!running) view.requests = { made: { accountId: id, status: 'success', result: { success: true } } };
    return __calls.length;
  }, running);
  await press(page, `${card}:not([role=switch])`, 'now');
  await wait(page, 3000);
  await press(page, '.settings-content [role=tab], .settings-content button', 'Backup Settings');
  const from = await page.evaluate(() => { __answers['backup.schedule.get'].requests = {}; return __calls.length; });
  await press(page, '.settings-content [role=tab], .settings-content button', 'Backup Schedule');
  await wait(page, 3000);
  await page.evaluate(([before, from]) => {
    const key = c => c.method + JSON.stringify(c.params), had = new Set(__calls.slice(0, before).map(key));
    const more = __calls.slice(from).filter(c => !had.has(key(c)) && had.add(key(c)));
    __calls.splice(before, __calls.length, ...more);
  }, [before, from]);
};

export const scenes = Object.fromEntries([
  scene('storage.page.rest', FORM, 'Storage'),
  scene('storage.page.used', FORM, 'Storage'),
  scene('storage.page.stopped', FORM, 'Storage'),
  scene('storage.rule.form', FORM, 'Storage', null, { press: [['.settings-form button', 'Add']] }),
  scene('storage.cache.ask', FORM, 'Storage', null, { press: [['.settings-form button', 'Clear Cache']] }),
  scene('storage.convert.ask', DIALOG, 'Storage', null, { press: [['.settings-form button', 'Convert']] }),
  scene('storage.empty.ask', DIALOG, 'Storage', null, { press: [['.settings-form button', 'Erase everything']] }),
  scene('usage.page.rest', FORM, 'Storage', 'Data usage'),
  scene('usage.page.limits', FORM, 'Storage', 'Data usage'),
  scene('backup.config.rest', BACKUP, 'Backup'),
  scene('backup.config.drive', BACKUP, 'Backup'),
  scene('backup.config.missing', BACKUP, 'Backup'),
  scene('backup.config.free', BACKUP, 'Backup'),
  // Settings with "Show advanced settings" off: made.json turns it off for these.
  ...['rest', 'custom', 'missing', 'free'].map(state => scene(`backup.simple.${state}`, SIMPLE, 'Backup')),
  // The press makes the service look, as in `watch`; what it asked for that isn't the page's.
  scene('backup.simple.running', SIMPLE, 'Backup', null, {
    watch: page => page.evaluate(() => { let n = 0; crypto.randomUUID = () => `made${n++}`; __answers['backup.run_now'] = null; }),
    press: [['[data-testid=regular-backup-now]']],
    then: async page => {
      await wait(page, 3000);
      await page.evaluate(() => { __answers['backup.schedule.get'].requests = Object.fromEntries(__calls.filter(c => c.method === 'backup.run_now').map(c => [c.params.requestId, { accountId: c.params.accountId, status: 'success', result: { success: true } }])); });
      await wait(page, 2500);
      await page.evaluate(() => { let seen = false; __calls.splice(0, __calls.length, ...__calls.filter(c => c.method !== 'backup.run_now' && (c.method !== 'backup.schedule.get' || !seen && (seen = true)))); });
    },
  }),
  scene('backup.reset.ask', DIALOG, 'Backup', null, { press: [['.settings-section button', 'Reset to default']] }),
  scene('backup.schedule.rest', BACKUP, 'Backup', 'Backup Schedule', { watch: watch(false), size: [1440, 4200] }),
  scene('backup.schedule.running', BACKUP, 'Backup', 'Backup Schedule', { watch: watch(true), size: [1440, 5000], then: async page => {
    // The service asks every two seconds until the run that it waits for is over, and only then is the page still.
    await page.evaluate(() => { __answers['backup.schedule.get'].requests = { made: { accountId: __answers.first, status: 'success', result: { success: true } } }; });
    await wait(page, 2500);
    await page.evaluate(() => { const seen = new Set(); __calls.splice(0, __calls.length, ...__calls.filter(c => c.method !== 'backup.schedule.get' && c.method !== 'backup.run_now' || !seen.has(c.method) && seen.add(c.method))); });
  } }),
  scene('backup.schedule.each', BACKUP, 'Backup', 'Backup Schedule', { watch: watch(false), size: [1440, 4800] }),
  scene('backup.schedule.free', BACKUP, 'Backup', 'Backup Schedule', { size: [1440, 5200], then: page => page.addStyleTag({ content: '* { filter: none !important; backdrop-filter: none !important }' }) }),
  scene('backup.verify.open', BACKUP, 'Backup', 'Backup Schedule', { watch: watch(false), size: [1440, 4200], press: [[card, 'Compare with']] }),
  scene('backup.records.on', BACKUP, 'Backup', 'Backup Schedule', { watch: watch(false), size: [1440, 4200] }),
  scene('backup.recordscode.ask', DIALOG, 'Backup', 'Backup Schedule', { watch: watch(false), size: [1440, 4200], press: [['[data-testid=records-archive] [role=switch]']] }),
  scene('backup.abd.rest', BACKUP, 'Backup', 'Archive & delete'),
  scene('backup.abd.running', BACKUP, 'Backup', 'Archive & delete'),
  scene('backup.abd.free', BACKUP, 'Backup', 'Archive & delete', { press: [['[data-testid=abd-setup-archive]']] }),
  scene('backup.abd.setup', BACKUP, 'Backup', 'Archive & delete', {
    press: [['[data-testid=abd-setup-archive]']],
    then: async page => {
      const id = await page.evaluate(() => __calls.filter(c => c.method === 'abd.preview').pop().params);
      await page.evaluate(p => __TAURI__.core.invoke('demo_emit_event', { event: 'abd-preview', payload: { ...p, state: 'ready' } }), id);
      await wait(page, 600);
    },
  }),
  scene('backup.restore.rest', BACKUP, 'Backup', 'Import & Export'),
  scene('backup.restore.free', BACKUP, 'Backup', 'Import & Export'),
  scene('backup.zip.ask', DIALOG, 'Backup', 'Import & Export', { press: [['.settings-section button', 'Export Backup']] }),
  scene('backup.mbox.ask', DIALOG, 'Backup', 'Import & Export', { press: [['.settings-section button', 'Import MBOX']] }),
  scene('backup.import.ask', DIALOG, 'Backup', 'Import & Export', { press: [['[data-testid=mail-import-open]']] }),
  scene('backup.import.options', DIALOG, 'Backup', 'Import & Export', { press: [['[data-testid=mail-import-open]'], ['[data-testid=mail-import-pick-outlook]']] }),
  scene('capsule.list.rest', PAGE, 'Time Capsule', null, { size: [1440, 900] }),
  scene('capsule.list.none', PAGE, 'Time Capsule', null, { size: [1440, 900] }),
  scene('capsule.folder.open', PAGE, 'Time Capsule', null, { size: [1440, 900], press: [['.settings-content [role=button]']] }),
  scene('capsule.mail.open', PAGE, 'Time Capsule', null, { size: [1440, 900], press: [['.settings-content [role=button]'], ['.snapshot-browser button.w-full.flex.items-center.gap-3']] }),
  scene('capsule.page.free', PAGE, 'Time Capsule', null, { size: [1440, 900] }),
  scene('capsule.config.rest', '.settings-content .settings-form', 'Time Capsule', null, { press: [['.settings-header button[title=Settings]']] }),
  scene('portable.page.rest', FORM, 'Portable'),
  scene('portable.page.running', FORM, 'Portable'),
  scene('portable.page.free', FORM, 'Portable'),
  scene('migration.source.rest', FORM, 'Migration'),
  scene('migration.target.rest', FORM, 'Migration', null, { press: [['.settings-form button[aria-pressed]'], ['.settings-form button', 'Next']] }),
  scene('migration.folders.rest', FORM, 'Migration', null, { press: [['.settings-form button[aria-pressed]'], ['.settings-form button', 'Next'], ['.settings-form button[aria-pressed][disabled] + button'], ['.settings-form button', 'Next']] }),
  scene('migration.review.rest', FORM, 'Migration', null, { press: [['.settings-form button[aria-pressed]'], ['.settings-form button', 'Next'], ['.settings-form button[aria-pressed][disabled] + button'], ['.settings-form button', 'Next'], ['.settings-form button', 'Next']] }),
  scene('migration.page.running', FORM, 'Migration'),
  scene('migration.page.done', FORM, 'Migration'),
  scene('migration.page.found', FORM, 'Migration'),
  scene('migration.page.free', FORM, 'Migration'),
  scene('migration.stop.ask', DIALOG, 'Migration', null, { press: [['.settings-form button', 'Cancel migration']] }),
  scene('banner.vault.missing', '.bg-mail-warning\\/10.border-b', null, null, { size: [1440, 900] }),
  scene('banner.custody.down', '.bg-mail-danger\\/10.border-b', null, null, { size: [1440, 900] }),
  scene('banner.drive.gone', '[data-testid=portable-disconnected]', null, null, { size: [1440, 900] }),
  scene('chip.format.running', '[data-testid=format-migration-job]', null, null, { size: [1440, 900] }),
  scene('chip.format.failed', '[data-testid=format-migration-job]', null, null, { size: [1440, 900] }),
  scene('chip.import.running', '[data-testid=mail-import-job]', null, null, { size: [1440, 900] }),
  scene('chip.import.done', '[data-testid=mail-import-job]', null, null, { size: [1440, 900] }),
  scene('chip.upload.running', '[data-testid=mbox-upload-job]', null, null, { size: [1440, 900] }),
  scene('chip.upload.stopped', '[data-testid=mbox-upload-job]', null, null, { size: [1440, 900] }),
  scene('tray.migration.running', '[data-testid=migration-toast]', null, null, { size: [1440, 900] }),
  scene('tray.migration.found', '.w-72', null, null, { size: [1440, 900] }),
  scene('tray.migration.discard', '.w-72', null, null, { size: [1440, 900], press: [['.w-72 button', 'Discard']] }),
  scene('tray.restore.running', '[data-testid=restore-bubble-running]', null, null, { size: [1440, 900] }),
  scene('tray.restore.failed', '[data-testid=restore-bubble-failed]', null, null, { size: [1440, 900] }),
  scene('restore.server.ask', DIALOG, null, null, { size: [1440, 900] }),
  scene('restore.server.running', DIALOG, null, null, { size: [1440, 900] }),
  scene('tray.abd.running', '[data-testid=abd-panel]', null, null, { size: [1440, 900], press: [['[data-testid=abd-pill-restore]']] }),
  scene('tray.abd.pill', '[data-testid=abd-pill]', null, null, { size: [1440, 900] }),
  scene('tray.abd.done', '[data-testid=abd-panel]', null, null, { size: [1440, 900] }),
]);
