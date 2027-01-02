// Today's states of first start, adding an account, the unlock cards, banners, dialogs and the Billing page.
// A scene starts its own window and ends at rest: fades run in real time, whatever the page's clock says; `with` gives the made-up helper program other answers and a clean first run.

// Answers some commands with our own, and starts again with them.
async function restart(page, { answers = {}, query = '', mac = false } = {}, ready = null) {
  await page.addInitScript(([answers, mac]) => {
    if (mac) Object.defineProperty(navigator, 'platform', { get: () => 'MacIntel' });
    let tauri;
    Object.defineProperty(window, '__TAURI__', {
      configurable: true,
      get: () => tauri,
      set: value => {
        const real = value.core.invoke;
        const invoke = (command, args = {}) => {
          const name = command === 'daemon_rpc' ? args.method : command;
          if (!(name in answers)) return real(command, args);
          // An account added here stands in the list from then on.
          if (name === 'accounts.add' && answers[name].ok) {
            const { password, oauth2AccessToken, oauth2RefreshToken, ...account } = args.params.account;
            answers['accounts.list'] = { accounts: [account], version: 2 };
            answers[name] = { ...answers[name], account };
          }
          globalThis.__calls?.push({ via: command === 'daemon_rpc' ? 'daemon' : 'shell', method: name, params: (command === 'daemon_rpc' ? args.params : args) ?? {} });
          return Promise.resolve(answers[name]);
        };
        tauri = { core: { invoke }, invoke };
      },
    });
  }, [answers, mac]);
  await page.goto(page.url().split('?')[0] + query);
  await page.addStyleTag({ content: '*,*::before,*::after{transition:none!important;animation:none!important;caret-color:transparent!important}' });
  if (ready) await page.waitForSelector(ready);
  await page.clock.runFor(3000);
}
const none = { 'accounts.list': { accounts: [], version: 1 }, 'credentials.get': { status: 'empty', credentials: {} } };
const click = async (page, selector) => { await page.locator(selector).first().click(); await page.clock.runFor(2000); };
const emit = async (page, event, payload) => {
  await page.evaluate(([event, payload]) => window.__MAILVAULT_DEMO__.backend.invoke('demo_emit_event', { event, payload }), [event, payload]);
  await page.clock.runFor(2000);
};
const first = page => restart(page, { answers: none, query: '?onboarding=1' }, '[data-testid=onboarding-splash]');
const form = async (page, name) => {
  await first(page);
  await click(page, '[data-testid=onboarding-continue]');
  await click(page, '[data-testid=onboarding-continue]');
  await click(page, '[data-testid=onboarding-add-mailbox]');
  if (name) await click(page, `.account-setup-window button:has-text("${name}")`);
};
const billing = async page => {
  await click(page, '[data-testid=open-settings]');
  await click(page, '[data-testid=settings-page] button:has-text("Billing")');
};
const free = { billingProfile: null, billingLastChecked: null, billingEmail: '' };
const signed = { billingEmail: 'ona@example.com', billingLastChecked: Date.parse('2027-01-04T09:42:00Z'), billingProfile: {
  customerId: 'made-up', hasSubscription: true, premiumAccess: true, status: 'trialing', interval: 'year', currentPeriodEnd: '2027-01-15T00:00:00Z', clientLimit: 5, activeClientCount: 2, currentClientId: 'a',
  activeClients: [{ clientId: 'a', clientName: 'Studio Mac', platform: 'macos', appVersion: '2.40.0', lastSeenAt: '2027-01-04T09:59:50Z' }, { clientId: 'b', clientName: 'Kitchen', platform: 'linux', appVersion: '2.39.0', lastSeenAt: '2027-01-02T10:00:00Z' }] } };
const fill = async (page, name, text) => { await page.locator(`.account-setup-window input[name=${name}]`).fill(text); };
const accounts = async page => { await click(page, '[data-testid=open-settings]'); await click(page, '[data-testid=settings-page] button:has-text("Accounts")'); };
const local = email => ({ 'accounts.list': { accounts: [{ id: 's', email, name: 'Ona', authType: 'password', imapHost: 'imap.example.com', imapPort: 993, smtpHost: 'smtp.example.com', smtpPort: 587 }], version: 1 }, count_local_folder: 12 });
const server = (page, email = 'ona@example.com', more = {}, ready = '[role=dialog] h2') => restart(page, { answers: { ...local(email), ...more } }, ready);

const scenesOf = {
  'onboarding.splash.rest': { fresh: true, at: '.onboarding-page', act: first },
  'onboarding.storage.rest': { fresh: true, at: '.onboarding-page', act: async page => { await first(page); await click(page, '[data-testid=onboarding-continue]'); } },
  'onboarding.account.rest': { fresh: true, at: '.onboarding-page', act: async page => { await first(page); await click(page, '[data-testid=onboarding-continue]'); await click(page, '[data-testid=onboarding-continue]'); } },
  'add.providers.rest': { fresh: true, at: '.account-setup-window', act: page => form(page) },
  'add.gmail.rest': { fresh: true, at: '.account-setup-window', act: page => form(page, 'Gmail') },
  'add.microsoft.rest': { fresh: true, at: '.account-setup-window', act: page => form(page, 'Microsoft') },
  'add.icloud.rest': { fresh: true, at: '.account-setup-window', act: page => form(page, 'iCloud') },
  'add.fastmail.rest': { fresh: true, at: '.account-setup-window', act: page => form(page, 'Fastmail') },
  'add.custom.rest': { fresh: true, at: '.account-setup-window', act: page => form(page, 'Other') },
  'add.manual.rest': { fresh: true, at: '.account-setup-window', act: async page => { await form(page, 'Other'); await click(page, '.account-setup-window button:has-text("Enter server settings manually")'); } },
  'add.discard.rest': { fresh: true, at: '[role=alertdialog]', act: async page => { await form(page, 'Yahoo'); await page.locator('input[name=email]').fill('ona@example.com'); await click(page, '.account-setup-window button[aria-label=Close]'); } },
  'billing.premium.rest': { fresh: true, at: '[data-testid=settings-content]', act: billing },
  'billing.free.rest': { settings: free, at: '[data-testid=settings-content]', act: billing },
  'billing.issues.rest': { fresh: true, at: '[data-testid=billing-issues]', act: async page => { await billing(page); await click(page, '[data-testid=settings-content] button:has-text("Manage Subscription")'); } },
  'share.plain.rest': { settings: free, at: '[role=dialog]:has(h2):not(:has([data-testid=settings-content]))', act: async page => { await billing(page); await click(page, '[data-testid=settings-content] button:has-text("Star")'); } },
  'bug.plain.rest': { fresh: true, at: '[role=dialog]:has([data-testid=bug-option-faq])', act: page => emit(page, 'report-bug', {}) },
  'update.plain.rest': { fresh: true, at: '[role=dialog]:has([data-testid=update-release-notes])', act: async page => {
    await restart(page, { answers: { 'app.release_notes': [{ version: '2.40.0', body: '### Added\n- **Tags** on mail\n- A calmer list\n\n### Fixed\n- Search finds attachments' }], 'app.release_commits': { total: 14, url: 'https://example.com/compare', commits: [{ sha: 'a1b2c3d', url: 'https://example.com/a', subject: 'Add tags to mail' }, { sha: 'e4f5a6b', url: 'https://example.com/b', subject: 'Fix attachment search' }] } } }, '[data-testid=email-row]');
    await emit(page, 'update-available', { version: '2.40.0', notes: '', isManualCheck: true });
  } },
  'graph.banner.rest': { fresh: true, at: '[data-testid=graph-imap-banner]', act: page => restart(page, { answers: { 'accounts.list': { accounts: [{ id: 'g', email: 'ona@outlook.example', name: 'Ona', authType: 'oauth2', oauth2Provider: 'microsoft', oauth2Transport: 'graph', imapHost: 'outlook.office365.com' }], version: 1 } } }, '[data-testid=graph-imap-banner]') },
  'portable.card.rest': { fresh: true, at: '[data-testid=portable-unlock-card]', act: page => emit(page, 'portable-status', { portable: true, locked: true, drive: 'STICK' }) },
  'keychain.refused.rest': { fresh: true, at: '.w-80.rounded-xl.overflow-hidden', act: async page => { await restart(page, { answers: { 'credentials.get': { status: 'denied', credentials: {} }, get_credentials: { status: 'denied', credentials: {} } } }, '.w-80.rounded-xl.overflow-hidden'); await page.clock.runFor(2000); } },
  'keychain.card.rest': { fresh: true, at: '[data-testid=keychain-unlock-card]', act: async page => { await restart(page, { mac: true }, '[data-testid=email-row]'); await emit(page, 'keychain-status', { blocked: true, reason: 'locked' }); } },
  'welcome.plain.rest': { fresh: true, at: '[data-testid=welcome-screen]', act: async page => { await first(page); await click(page, '[data-testid=onboarding-skip]'); await click(page, '[data-testid=onboarding-resume-prompt] button[aria-label=Close]'); } },
  'welcome.resume.rest': { fresh: true, at: '[data-testid=onboarding-resume-prompt]', act: async page => { await first(page); await click(page, '[data-testid=onboarding-skip]'); } },
  'banner.offline.rest': { fresh: true, at: '.app-banners', act: async page => { await page.addInitScript(() => Object.defineProperty(navigator, 'onLine', { get: () => false })); await restart(page, { answers: { 'net.probe': { online: false }, 'daemon.heartbeat': { online: false }, check_network_connectivity: false } }, '[data-testid=offline-banner]'); } },
  'banner.drive.rest': { fresh: true, at: '.app-banners', act: page => emit(page, 'portable-status', { portable: true, locked: false, disconnected: true }) },
  'storage.free.rest': { settings: free, at: '.onboarding-page', act: async page => { await first(page); await click(page, '[data-testid=onboarding-continue]'); } },
  'add.gmail.advanced': { fresh: true, at: '.account-setup-window', act: async page => { await form(page, 'Microsoft'); await click(page, '.account-setup-window button:has-text("Advanced")'); } },
  'add.icloud.help': { fresh: true, at: '.account-setup-window', act: async page => { await form(page, 'iCloud'); await fill(page, 'email', 'ona@example.com'); } },
  'add.custom.error': { fresh: true, at: '.account-setup-window', act: async page => {
    await restart(page, { answers: { ...none, 'accounts.add': { ok: false, stage: 'probe', errorCode: 'auth', error: 'errors.conn.couldReachMailServerCheck', host: 'imap.example.com', port: 993 } }, query: '?onboarding=1' }, '[data-testid=onboarding-splash]');
    for (const next of ['onboarding-continue', 'onboarding-continue', 'onboarding-add-mailbox']) await click(page, `[data-testid=${next}]`);
    await click(page, '.account-setup-window button:has-text("Yahoo")');
    await fill(page, 'email', 'ona@example.com'); await fill(page, 'password', 'made-up');
    await click(page, '.account-setup-window button[type=submit]');
  } },
  'celebrate.tour.rest': { fresh: true, at: '.mail-arrival', act: async page => {
    await restart(page, { answers: { ...none, 'accounts.add': { ok: true, version: 2, credentialVersion: 2, hostChanged: false, connectionCheck: { host: 'imap.example.com', messageCount: 12, fromAddress: 'ona@example.com' } } }, query: '?onboarding=1' }, '[data-testid=onboarding-splash]');
    for (const next of ['onboarding-continue', 'onboarding-continue', 'onboarding-add-mailbox']) await click(page, `[data-testid=${next}]`);
    await click(page, '.account-setup-window button:has-text("Yahoo")');
    await fill(page, 'email', 'ona@example.com'); await fill(page, 'password', 'made-up');
    await click(page, '.account-setup-window button[type=submit]');
  } },
  'update.failed.rest': { fresh: true, at: '[role=alertdialog]', act: page => emit(page, 'sparkle://did-abort-with-error', { domain: 'SUSparkleErrorDomain', code: 4005 }) },
  'server.form.rest': { settings: { changeServerAccountId: 's' }, at: '[role=dialog]:has(h2)', act: page => server(page) },
  'server.free.rest': { settings: { ...free, changeServerAccountId: 's' }, at: '[data-testid=change-server-upsell]', act: page => server(page, 'ona@example.com', {}, '[data-testid=change-server-upsell]') },
  'server.done.rest': { settings: { changeServerAccountId: 's' }, at: '[role=dialog]:has(h2)', act: async page => {
    await server(page, 'ona@example.com', { 'accounts.update': { ok: true, account: { id: 's', email: 'ona@example.com' }, version: 2, credentialVersion: 2, hostChanged: true, connectionCheck: null }, count_local_folder: 0, dns_mail_health: { warnings: ['MX still points at the old server'] } });
    await page.locator('[role=dialog] input[type=password]').fill('made-up');
    await click(page, '[role=dialog] button:has-text("Verify")');
  } },
  'server.upload.rest': { settings: { changeServerAccountId: 's' }, at: '[role=dialog]:has(h2)', act: async page => {
    await server(page, 'ona@example.com', { 'accounts.update': { ok: true, account: { id: 's', email: 'ona@example.com' }, version: 2, credentialVersion: 2, hostChanged: true, connectionCheck: null }, });
    await page.locator('[role=dialog] input[type=password]').fill('made-up');
    await click(page, '[role=dialog] button:has-text("Verify")');
  } },
  'billing.signed.rest': { settings: signed, at: '[data-testid=settings-content]', act: billing },
  'billing.signout.rest': { settings: signed, at: '[role=alertdialog]', act: async page => { await billing(page); await click(page, '[data-testid=settings-content] button:has-text("Sign out")'); } },
};

// A fade still running would be measured half way: wait for it in real time, with no pointer over the part and no field chosen.
export const scenes = Object.fromEntries(Object.entries(scenesOf).map(([name, scene]) => [name, { ...scene, act: async page => {
  await scene.act(page);
  await page.mouse.move(1439, 899);
  await page.evaluate(() => document.activeElement?.blur());
  await page.clock.runFor(1000);
  await page.waitForTimeout(900);
} }]));
