// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';

vi.mock('../renderMessageToCanvas', () => ({ renderMessageToCanvas: vi.fn(), measureMessageHeight: vi.fn() }));
// The link verdicts are the daemon's (`body.classify_links`), answered as it answers these links.
vi.mock('../../bodyScan', async (orig) => (await import('../../../test/bodyScan')).stubLinkVerdicts(orig, {
  'http://claim.example/c/rokas%40example.lt?t=SECRET': 'red',
  'javascript:run()': 'red',
}));
// A mail with no HTML goes through the body loader, as a list row does.
vi.mock('../bodyResolver', () => ({ resolveMessageBody: async (email) => ({ ok: true, email }) }));
vi.mock('../../../stores/settingsStore', () => ({
  hasPremiumAccess: () => true,
  useSettingsStore: { getState: () => ({ billingProfile: { hasSubscription: true } }) },
}));
vi.mock('../../../stores/mailStore', () => ({
  useMailStore: { getState: () => ({ accounts: [], activeAccountId: 'acct-1', activeMailbox: 'INBOX' }) },
}));
// The daemon's verdict on `spam` below: Reply-To on another domain, SPF and DMARC failed.
vi.mock('../../senderVerdict', async (importOriginal) => {
  const { stubSenderVerdicts, verdict, issue } = await import('../../../test/senderVerdicts');
  return stubSenderVerdicts(importOriginal, () => verdict({
    status: 'danger',
    issues: [
      issue('warning', 'replyAddressDiffersSender', { replyToAddr: 'collect@elsewhere.example' }),
      issue('danger', 'senderAuthenticationFailedEmailMay', { failures: 'SPF, DMARC' }),
    ],
    auth: { spf: 'fail', dkim: 'none', dmarc: 'fail' },
  }));
});

const { prepareSocialMessage } = await import('../exportService');
const { buildNameDictionary } = await import('../../../utils/privacy/piiDetector');
const { PEOPLE, NEEDLES } = await import('../../../test/privacyFixtures');

const dict = buildNameDictionary({ names: PEOPLE.names });
const noLeak = (s) => NEEDLES.forEach(n => expect(s, n).not.toContain(n));

const spam = {
  uid: 5, subject: 'You won', date: new Date('2026-09-01T10:00:00Z'),
  from: { name: 'Prize Desk', address: 'win@prize.example' },
  to: [{ name: 'Rokas Ambrazevičius', address: 'rokas@example.lt' }],
  replyTo: [{ address: 'collect@elsewhere.example' }],
  authenticationResults: 'mx; spf=fail; dkim=none; dmarc=fail',
  html: '<p>Hi Rokas Ambrazevičius, claim at <a href="http://claim.example/c/rokas%40example.lt?t=SECRET">https://bank.example</a>'
    + ' or <a href="javascript:run()">here</a> or <a href="https://fine.example/ok">fine</a></p>',
};
const prepare = (message, opts) => prepareSocialMessage(message, { mirror: false, ...opts });

describe('prepareSocialMessage: details and links', () => {
  it('returns neither unless asked', async () => {
    const r = await prepare(spam);
    expect(r.details).toBeNull();
    expect(r.links).toBeNull();
  });

  it('unredacted: the real sender model and every web or script link, worst first', async () => {
    const r = await prepare(spam, { details: true, links: true });
    expect(r.details).toMatchObject({ address: 'win@prize.example', name: 'Prize Desk', auth: { spf: 'fail', dkim: 'none', dmarc: 'fail' } });
    expect(r.details.issues.map(i => i.level)).toContain('danger');
    expect(r.details.replyTo).toEqual({ address: 'collect@elsewhere.example', matches: false });
    // javascript: is gone from the sanitized body but still listed.
    expect(r.body).not.toContain('javascript:');
    expect(r.links.links.map(l => l.href)).toEqual([
      'http://claim.example/c/rokas%40example.lt?t=SECRET', // red: the text shows bank.example
      'javascript:run()',
      'https://fine.example/ok',
    ]);
    expect(r.links.links.map(l => l.level)).toEqual(['red', 'red', null]);
  });

  it('redacted: masked sender model, host-only links, no person anywhere in what is returned', async () => {
    const r = await prepare(spam, { redact: { dict, format: 'image' }, details: true, links: true });
    expect(r.details.address).toBe('xxx@xxxxx.xxxxxxx');
    expect(r.details.name).toBe('xxxxx xxxx');
    expect(r.details.auth.spf).toBe('fail'); // the verdicts are not people
    expect(r.links.links.map(l => l.href).sort()).toEqual(['http://claim.example', 'https://fine.example', 'javascript:']);
    const all = JSON.stringify({ details: r.details, links: r.links, message: r.message, body: r.body });
    noLeak(all);
    for (const leak of ['SECRET', 'win@prize', 'collect@elsewhere', 'Prize Desk']) expect(all).not.toContain(leak);
  });

  it('redacted with a reveal: the sender stays readable in the header, the model and the body keeps the rest masked', async () => {
    const reveal = new Set(['win@prize.example', 'prize desk', 'collect@elsewhere.example']);
    const r = await prepare(spam, { redact: { dict: { ...dict, reveal }, format: 'image' }, details: true, links: true });
    expect(r.message.from).toEqual({ name: 'Prize Desk', address: 'win@prize.example' });
    expect(r.details).toMatchObject({ address: 'win@prize.example', name: 'Prize Desk', replyTo: { address: 'collect@elsewhere.example' } });
    expect(r.message.to[0].address).toBe('xxxxx@xxxxxxx.xx');
    noLeak(JSON.stringify({ details: r.details, message: { ...r.message, from: null, replyTo: null }, body: r.body }));
  });

  it('reveal survives a cold host: an empty host dictionary with a reveal still reveals', async () => {
    const cold = { ...buildNameDictionary({ names: [] }), reveal: new Set(['win@prize.example']) };
    const r = await prepare(spam, { redact: { dict: cold, format: 'image' } });
    expect(r.message.from.address).toBe('win@prize.example');
    expect(r.message.to[0].address).toBe('xxxxx@xxxxxxx.xx');
  });
});

describe('prepareSocialMessage: quoted text folded as in the reader', () => {
  const reply = {
    ...spam,
    html: '<div>Fresh words</div><div class="gmail_quote"><div class="gmail_attr">On Monday Ann wrote:</div>'
      + '<blockquote class="gmail_quote">Old words of Rokas Ambrazevičius <a href="https://old.example/x">old</a></blockquote></div>',
  };

  it('leaves the quote out for the reader\'s fold mark, and its links off the list', async () => {
    const r = await prepare(reply, { foldQuotes: true, links: true });
    expect(r.body).toContain('Fresh words');
    expect(r.body).toContain('On Monday Ann wrote:');
    expect(r.body).toContain('⋯');
    expect(r.body).not.toContain('Old words');
    expect(r.links.links).toEqual([]);
  });

  it('keeps the whole mail unless asked', async () => {
    const r = await prepare(reply, { links: true });
    expect(r.body).toContain('Old words');
    expect(r.body).not.toContain('⋯');
    expect(r.links.links).toHaveLength(1);
  });

  it('redacted: a folded word never reaches the hit map', async () => {
    const seen = [];
    await prepare(reply, { foldQuotes: true, redact: { dict, format: 'image', hooks: { onText: (_, original) => seen.push(original) } } });
    expect(seen.join(' ')).not.toContain('Ambrazevi');
  });

  it('folds what follows an Outlook header', async () => {
    const r = await prepare({ ...spam, html: '<div>Fresh words</div><div>From: Ann Sent: Monday</div><div>Old words</div>' }, { foldQuotes: true });
    expect(r.body).toContain('Fresh words');
    expect(r.body).not.toContain('Old words');
    expect(r.body.match(/⋯/g)).toHaveLength(1);
  });

  it('folds a plain-text reply too', async () => {
    const r = await prepare({ ...spam, html: '', text: 'Fresh words\n\n> Old words\n> more' }, { foldQuotes: true });
    expect(r.body).toContain('Fresh words');
    expect(r.body).toContain('⋯');
    expect(r.body).not.toContain('Old words');
  });

  it('folds the signature under one mark, as the reader does by default', async () => {
    const r = await prepare({ ...spam, html: '<div>Fresh words</div><div class="gmail_signature">Ann, Head of Prizes</div>' }, { foldQuotes: true });
    expect(r.body).not.toContain('Head of Prizes');
    expect(r.body.match(/Show signature/g)).toHaveLength(1);
  });

  it('shows a mail that is all quote whole', async () => {
    const r = await prepare({ ...spam, html: '<blockquote>Old words</blockquote>' }, { foldQuotes: true });
    expect(r.body).toContain('Old words');
    expect(r.body).not.toContain('⋯');
  });
});

describe('prepareSocialMessage: for the hit map', () => {
  it('hands back the message as it reads next to the masked one, redacted or not', async () => {
    const plain = await prepare(spam);
    expect(plain.plainMessage).toBe(plain.message);
    const r = await prepare(spam, { redact: { dict, format: 'image' } });
    expect(r.plainMessage.from.name).toBe('Prize Desk');
    expect(r.plainMessage.to[0].name).toBe('Rokas Ambrazevičius');
    expect(r.message.to[0].name).not.toContain('Rokas');
  });

  it('lets the caller see each body mask\'s original, without the original reaching the markup', async () => {
    const seen = [];
    const r = await prepare(spam, { redact: { dict, format: 'image', hooks: { onText: (span, original) => { span.setAttribute('data-mv-i', String(seen.push(original) - 1)); } } } });
    expect(seen.join(' ')).toContain('Ambrazevi');
    expect(r.body).toContain('data-mv-i="0"');
    noLeak(r.body);
  });
});

