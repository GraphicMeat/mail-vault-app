/**
 * E2E: Delete pressed while the message's body is still downloading.
 *
 * Reported as "while email is loading - hitting delete causes lag". The reader
 * declined the key until the body was in, so the press did nothing for as long
 * as the server took; and a message deleted by another way meanwhile came back
 * into the reading pane when its body arrived.
 *
 * luke's SlowOpen folder is this spec's own (wdio.conf.js): the server holds
 * the body of uid 9761 for 12 s, so everything asserted before that is asserted
 * with the download on the wire.
 */
import { ImapFlow } from 'imapflow';
import { MOCK_PASSWORD } from './mockImap.js';
import { waitForApp, waitForEmails, switchToFolder } from './helpers.js';

const LUKE = 'luke@mock.test';
const LUKE_SERVER = 0;              // MOCK_ACCOUNTS order: luke, vader, yoda
const SLOW_UID = 9761;
const BODY_MS = 12_000;

const state = () => browser.execute((uid) => {
  const s = window.__MAIL_STORE__.getState();
  return {
    listed: s.sortedEmails.some(e => e.uid === uid),
    loading: !!document.querySelector('[data-testid="email-viewer-loading"], [data-testid="email-body-loading"]'),
    reader: !!document.querySelector('.email-reader'),
    asking: !!document.querySelector('.reader-confirm'),
    selected: s.selectedEmailId,
  };
}, SLOW_UID);

describe('Delete while the body still loads', function () {
  this.timeout(180_000);

  before(async function () {
    await waitForApp();
    await waitForEmails();
    await switchToFolder(LUKE, 'SlowOpen');
    // Nothing to open after the delete: the pane must end empty.
    await browser.execute(() => window.__SETTINGS_STORE__.getState().setAfterDeleteSelect('none'));
  });

  // The setting and luke's Trash as they were: later specs read both.
  after(async function () {
    await browser.execute(() => {
      const { setAfterDeleteSelect } = window.__SETTINGS_STORE__.getState();
      setAfterDeleteSelect(window.__SETTINGS_STORE__.getInitialState().afterDeleteSelect);
    });
    const { host, port } = browser.mockImap[LUKE_SERVER];
    const client = new ImapFlow({ host, port, secure: false, auth: { user: LUKE, pass: MOCK_PASSWORD }, logger: false });
    await client.connect();
    const lock = await client.getMailboxLock('Trash');
    try {
      const uids = await client.search({ subject: 'Slow open' }, { uid: true });
      if (uids.length) await client.messageDelete(uids, { uid: true });
    } finally {
      lock.release();
      await client.logout();
    }
  });

  it('asks at once, takes the row at once, and the late body reopens nothing', async function () {
    const openedAt = Date.now();
    await browser.execute((uid) => document.querySelector(`[data-testid="email-row"][data-uid="${uid}"]`).click(), SLOW_UID);
    await browser.waitUntil(async () => (await state()).loading, { timeout: 5000, interval: 50, timeoutMsg: 'the body was not loading' });

    await browser.execute(() => document.body.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Backspace', code: 'Backspace', bubbles: true, cancelable: true })));
    await browser.waitUntil(async () => (await state()).asking, { timeout: 2000, interval: 50, timeoutMsg: 'Delete did nothing while the body was loading' });

    // Timed in the page: a WebDriver round trip is no part of what is felt.
    const ms = await browser.executeAsync((uid, done) => {
      const t0 = performance.now();
      const listed = () => window.__MAIL_STORE__.getState().sortedEmails.some(e => e.uid === uid);
      document.querySelector('.reader-confirm').click();
      const tick = () => (!listed() || performance.now() - t0 > 5000 ? done(Math.round(performance.now() - t0)) : setTimeout(tick, 5));
      tick();
    }, SLOW_UID);
    console.log(`[delete-while-loading] confirm to row gone: ${ms} ms`);
    expect(ms).toBeLessThan(1000);
    // Anti-vacuity: the server still holds the body.
    expect(Date.now() - openedAt).toBeLessThan(BODY_MS);
    expect(await state()).toMatchObject({ listed: false, loading: false, reader: false, selected: null });

    await browser.pause(BODY_MS - (Date.now() - openedAt) + 3000);
    expect(await state()).toMatchObject({ listed: false, loading: false, reader: false, selected: null });
  });
});
