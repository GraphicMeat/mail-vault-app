/**
 * The newest mail shows first, whatever else a folder's check still has to do.
 *
 * The report: "when I select an inbox, it takes a while for latest content to
 * appear". Opening a folder syncs it, and the headers of new mail waited for
 * the whole flag check of the folder (51 s on a 4000-message inbox) before the
 * list could show them.
 *
 * One account's flag check is stalled here on its own mock server; the times
 * are read from the drawn rows. The arrival goes to a folder no IDLE watches,
 * so only the check that opening it starts can find it.
 */
import { ImapFlow } from 'imapflow';
import { waitForApp, waitForEmails, visibleRowSubjects } from './helpers.js';
import { startMockImap, mailbox, mockAccount, slowCommandWith, MOCK_PASSWORD } from './mockImap.js';

const SLOW = { id: '71717171-7171-4717-8717-717171717171', email: 'newest-slow@mock.test' };
const FAST = { id: '72727272-7272-4727-8727-727272727272', email: 'newest-fast@mock.test' };
const STALL_MS = 10_000;
/** Well under the stall, with room for a loaded runner. */
const SOON_MS = 5_000;

async function store(action, args = []) {
  await browser.execute((name, values) => {
    window.__NF__ = null;
    Promise.resolve().then(() => window.__MAIL_STORE__.getState()[name](...values)).then(
      (value) => { window.__NF__ = { ok: true, id: value?.id || null }; },
      (error) => { window.__NF__ = { ok: false, reason: String(error?.message || error) }; },
    );
  }, action, args);
  const result = await browser.waitUntil(() => browser.execute(() => window.__NF__),
    { timeout: 120_000, interval: 200, timeoutMsg: `${action} did not settle` });
  if (!result.ok) throw new Error(`${action}: ${result.reason}`);
  return result.id;
}

/** Start the switch a sidebar click makes, without waiting for it. */
const open = (account, folder) => browser.execute((id, box) => {
  void window.__MAIL_STORE__.getState().activateAccount(id, box);
}, account.id, folder);

const openAllInboxes = async () => expect(await browser.execute(() => {
  const button = document.querySelector('[data-testid="all-inboxes-btn"]');
  button?.click();
  return !!button;
})).toBe(true);

/** Milliseconds from `from` until a row with `subject` is drawn. */
async function shownAfter(from, subject) {
  await browser.waitUntil(async () => (await visibleRowSubjects()).some((row) => row.includes(subject)), {
    timeout: 60_000, interval: 50, timeoutMsg: `"${subject}" was never drawn`,
  });
  return Date.now() - from;
}

describe('Newest mail first', function () {
  this.timeout(300_000);
  const servers = [];
  const added = [];

  const session = async (server, folder, run) => {
    const client = new ImapFlow({ host: server.host, port: server.port, secure: false, logger: false,
      auth: { user: 'e2e-harness', pass: MOCK_PASSWORD } });
    await client.connect();
    try {
      await client.mailboxOpen(folder);
      return await run(client);
    } finally { await client.logout(); }
  };

  /** New mail, dated past every fixture so it is the newest row of any list. */
  const deliver = (server, folder, subject, day) => session(server, folder, (client) => client.append(folder,
    Buffer.from([`From: Postman <postman@mock.test>`, 'To: me@mock.test', `Subject: ${subject}`,
      `Date: ${new Date(Date.UTC(2033, 0, day)).toUTCString()}`, `Message-ID: <${subject.replace(/\W+/g, '-')}@mock.test>`,
      'Content-Type: text/plain; charset=utf-8', '', `${subject} body`, ''].join('\r\n')), [], new Date(Date.UTC(2033, 0, day))));

  /** No command reached the slow server for `ms`: its checks are done. */
  async function quiet(server, ms) {
    let seen = -1;
    let since = Date.now();
    await browser.waitUntil(() => {
      if (server.commands.length !== seen) { seen = server.commands.length; since = Date.now(); }
      return Date.now() - since > ms;
    }, { timeout: 180_000, interval: 500, timeoutMsg: 'the slow account never settled' });
  }

  const flagChecks = (server) => server.commands.filter((line) => /FETCH 1:\* \(UID FLAGS\)/i.test(line)).length;

  before(async function () {
    await waitForApp();
    await waitForEmails();
    for (const [account, faults, prefix] of [
      [SLOW, [slowCommandWith('FETCH', '1:* (UID FLAGS)', STALL_MS)], 'Slow account'],
      [FAST, [], 'Fast account'],
    ]) {
      const server = await startMockImap({ state: { mailboxes: [
        mailbox('INBOX', 30, { owner: account.email, subjectPrefix: `${prefix} inbox` }),
        mailbox('Projects', 60, { owner: account.email, subjectPrefix: `${prefix} project` }),
        mailbox('Trash', 0, { owner: account.email, attrs: ['\\Trash'] }),
      ] }, faults }, { logCommands: true });
      servers.push(server);
      expect(await store('addAccount', [mockAccount({ ...account, port: server.port, smtpPort: server.smtpPort })])).toBe(account.id);
      added.push(account.id);
      // Only the first account opens by itself; its folders come with its inbox.
      await store('activateAccount', [account.id, 'INBOX']);
      await browser.waitUntil(() => browser.execute((id) => {
        const s = window.__MAIL_STORE__.getState();
        return s.activeAccountId === id && (s.mailboxes || []).some((m) => m.path === 'Projects');
      }, account.id), { timeout: 60_000, interval: 200, timeoutMsg: `${prefix}: the folders never came` });
      await store('activateAccount', [account.id, 'Projects']);
      await shownAfter(Date.now(), `${prefix} project 60`);
      await store('activateAccount', [account.id, 'INBOX']);
      await shownAfter(Date.now(), `${prefix} inbox 30`);
    }
    await quiet(servers[0], STALL_MS + 3_000);
  });

  after(async function () {
    for (const id of added) { try { await store('removeAccount', [id]); } catch { /* the run ends anyway */ } }
    for (const server of servers) server.stop();
  });

  it('draws a folder and its new mail while the folder\'s flag check stalls', async function () {
    const [slow] = servers;
    await deliver(slow, 'Projects', 'Slow arrival', 1);
    const checks = flagChecks(slow);
    const from = Date.now();
    await open(SLOW, 'Projects');
    const cached = await shownAfter(from, 'Slow account project 60');
    const arrival = await shownAfter(from, 'Slow arrival');
    console.log(`[newest-first] slow folder: cached rows ${cached} ms, new mail ${arrival} ms (check stalled ${STALL_MS} ms)`);
    // The stall is real, or the times say nothing.
    await browser.waitUntil(() => flagChecks(slow) > checks, { timeout: 15_000, timeoutMsg: 'opening the folder never checked its flags' });
    expect(cached).toBeLessThan(SOON_MS);
    expect(arrival).toBeLessThan(SOON_MS);
    expect((await visibleRowSubjects())[0]).toContain('Slow arrival');
  });

  it('opens another account\'s inbox and All Inboxes while that check still runs', async function () {
    const [slow, fast] = servers;
    await quiet(slow, STALL_MS + 3_000);
    await deliver(slow, 'Projects', 'Slow arrival two', 2);
    const checks = flagChecks(slow);
    await open(SLOW, 'Projects');
    await browser.waitUntil(() => flagChecks(slow) > checks, { timeout: 15_000, timeoutMsg: 'the folder never checked its flags' });

    await deliver(fast, 'INBOX', 'Fast arrival', 3);
    let from = Date.now();
    await open(FAST, 'INBOX');
    const other = await shownAfter(from, 'Fast arrival');

    await deliver(slow, 'INBOX', 'Slow inbox arrival', 4);
    from = Date.now();
    await openAllInboxes();
    const unified = Math.max(await shownAfter(from, 'Fast arrival'), await shownAfter(from, 'Slow inbox arrival'));
    console.log(`[newest-first] other account ${other} ms, All Inboxes ${unified} ms (check stalled ${STALL_MS} ms)`);
    expect(other).toBeLessThan(SOON_MS);
    expect(unified).toBeLessThan(SOON_MS);
  });
});
