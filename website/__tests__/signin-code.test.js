import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const { createSigninCode, RESPONSES, normalizeEmail } = require('../api/signin-code.js');
const mail = require('../api/signin-code-email.js');

const MIN = 60 * 1000;
const HOUR = 60 * MIN;

// An in-memory stand-in for the two tables the module touches. It answers the
// exact statements signin-code.js issues and fails loudly on any other.
function fakeDb(customers = {}) {
  const rows = [];
  let nextId = 1;
  const calls = [];
  return {
    rows,
    calls,
    async execute(sql, p = []) {
      const q = sql.replace(/\s+/g, ' ').trim();
      calls.push([q, p]);
      if (q.startsWith('SELECT stripe_customer_id FROM billing_customers WHERE email = ?')) {
        return [customers[p[0]] ? [{ stripe_customer_id: customers[p[0]] }] : [], []];
      }
      if (q.startsWith('DELETE FROM billing_signin_codes WHERE expires_at <')) {
        for (let i = rows.length - 1; i >= 0; i--) if (rows[i].expires_at < p[0]) rows.splice(i, 1);
        return [{ affectedRows: 0 }, []];
      }
      if (q.startsWith('UPDATE billing_signin_codes SET used_at = ? WHERE email = ? AND used_at IS NULL')) {
        let n = 0;
        for (const r of rows) if (r.email === p[1] && r.used_at == null) { r.used_at = p[0]; n++; }
        return [{ affectedRows: n }, []];
      }
      if (q.startsWith('INSERT INTO billing_signin_codes')) {
        rows.push({ id: nextId++, email: p[0], code_hash: p[1], expires_at: p[2], attempts: 0, used_at: null, request_id: p[4] ?? null, wait_hash: p[5] ?? null, approved_at: null });
        return [{ insertId: nextId - 1, affectedRows: 1 }, []];
      }
      // The live codes of an address, newest first (with or without their request ref).
      const live = /^SELECT id, code_hash(, request_id)? FROM billing_signin_codes WHERE email = \? AND used_at IS NULL AND expires_at > \? ORDER BY id DESC LIMIT (\d+)$/.exec(q);
      if (live) {
        const found = rows.filter((x) => x.email === p[0] && x.used_at == null && x.expires_at > p[1]).sort((a, b) => b.id - a.id).slice(0, Number(live[2]));
        return [found.map((r) => ({ id: r.id, code_hash: r.code_hash, ...(live[1] ? { request_id: r.request_id } : {}) })), []];
      }
      if (q.startsWith('UPDATE billing_signin_codes SET attempts = attempts + 1 WHERE id = ?')) {
        const r = rows.find((x) => x.id === p[0]);
        const ok = r && r.used_at == null && r.attempts < p[1] && r.expires_at > p[2];
        if (ok) r.attempts++;
        return [{ affectedRows: ok ? 1 : 0 }, []];
      }
      if (q.startsWith('UPDATE billing_signin_codes SET used_at = ? WHERE id = ? AND used_at IS NULL')) {
        const r = rows.find((x) => x.id === p[1]);
        const ok = r && r.used_at == null;
        if (ok) r.used_at = p[0];
        return [{ affectedRows: ok ? 1 : 0 }, []];
      }
      if (q === 'UPDATE billing_signin_codes SET approved_at = ? WHERE id = ? AND used_at IS NULL AND wait_hash IS NOT NULL') {
        const r = rows.find((x) => x.id === p[1] && x.used_at == null && x.wait_hash);
        if (r) r.approved_at = p[0];
        return [{ affectedRows: r ? 1 : 0 }, []];
      }
      if (q === 'SELECT id, email FROM billing_signin_codes WHERE wait_hash = ? AND used_at IS NULL AND approved_at > ?') {
        return [rows.filter((x) => x.wait_hash === p[0] && x.used_at == null && x.approved_at > p[1]), []];
      }
      throw new Error(`unexpected SQL: ${q}`);
    },
  };
}

function setup({ customers = { 'reader@example.com': 'cus_123' }, ...opts } = {}) {
  const db = fakeDb(customers);
  const sent = [];
  const clock = { t: 1_800_000_000_000 };
  const codes = [];
  const signin = createSigninCode({
    getDb: () => db,
    send: async (endpoint, payload) => { sent.push({ endpoint, ...payload }); },
    configured: () => true,
    now: () => clock.t,
    logError: () => {},
    ...opts,
  });
  const codeOf = (i = sent.length - 1) => sent[i].text.match(/\b(\d{6})\b/)[1];
  return { db, sent, clock, codes, signin, codeOf };
}

describe('signin start', () => {
  it('mails a 6-digit code to a billing customer and answers ok', async () => {
    const { signin, sent, db } = setup();
    expect(await signin.start({ email: 'reader@example.com' })).toBe('ok');
    await signin.drain();
    expect(sent).toHaveLength(1);
    expect(sent[0].endpoint).toBe('send');
    expect(sent[0].to).toBe('reader@example.com');
    expect(sent[0].text).toMatch(/\b\d{6}\b/);
    expect(sent[0].html).toMatch(/\b\d{6}\b/);
    // only a hash is stored, never the code
    const code = sent[0].text.match(/\b(\d{6})\b/)[1];
    expect(JSON.stringify(db.rows)).not.toContain(code);
    expect(db.rows[0].code_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('matches the address case-insensitively, as customers are stored lowercased', async () => {
    const { signin, sent } = setup();
    await signin.start({ email: '  Reader@Example.COM ' });
    await signin.drain();
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe('reader@example.com');
    expect(normalizeEmail(' A@B.co ')).toBe('a@b.co');
  });

  it('answers the same for an unknown address, and tells its owner there is no subscription', async () => {
    const { signin, sent } = setup();
    expect(await signin.start({ email: 'nobody@example.com', lang: 'fr', requestId: 'K7Q2' })).toBe('ok');
    await signin.drain();
    expect(sent).toHaveLength(1);
    expect([sent[0].to, sent[0].subject]).toEqual(['nobody@example.com', mail.COPY.fr.noneSubject]);
    expect(sent[0].text).not.toMatch(/\d{6}/);
    expect(sent[0].html).not.toMatch(/<a /);
    expect(RESPONSES.ok).toEqual([200, { ok: true }]);
  });

  it('answers ok for garbage input without sending', async () => {
    const { signin, sent, db } = setup();
    for (const email of [undefined, 42, '', 'not-an-email', 'a@b.co'.padEnd(300, 'x')]) {
      expect(await signin.start({ email })).toBe('ok');
    }
    await signin.drain();
    expect(sent).toHaveLength(0);
    expect(db.rows).toHaveLength(0);
  });

  it('limits one address to 3 codes an hour, known or not', async () => {
    for (const email of ['reader@example.com', 'nobody@example.com']) {
      const { signin, sent, clock } = setup();
      expect(await signin.start({ email })).toBe('ok');
      expect(await signin.start({ email })).toBe('ok');
      expect(await signin.start({ email })).toBe('ok');
      expect(await signin.start({ email })).toBe('limited');
      expect(RESPONSES.limited).toEqual([429, { error: 'rate_limited' }]);
      await signin.drain();
      if (email.startsWith('reader')) expect(sent).toHaveLength(3);
      clock.t += HOUR + 1;
      expect(await signin.start({ email })).toBe('ok');
    }
  });

  it('is unavailable-silent when mail is not configured, and logs that once', async () => {
    const errors = [];
    const { signin, sent } = setup({ configured: () => false, logError: (m) => errors.push(m) });
    expect(await signin.start({ email: 'reader@example.com' })).toBe('ok');
    await signin.drain();
    expect(sent).toHaveLength(0);
    expect(errors).toEqual(['[signin] mail sender not configured: a sign-in code for a customer was not mailed']);
    // once per process, and never for an unknown address (the answer must not differ)
    expect(await signin.start({ email: 'reader@example.com' })).toBe('ok');
    expect(errors).toHaveLength(1);
    const quiet = [];
    const other = setup({ configured: () => false, logError: (m) => quiet.push(m) });
    expect(await other.signin.start({ email: 'nobody@example.com' })).toBe('ok');
    expect(quiet).toHaveLength(0);
    expect(errors.join(' ')).not.toContain('reader@example.com');
  });

  it('purges rows a day past their expiry without a new start', async () => {
    const { signin, db, clock } = setup();
    expect(await signin.start({ email: 'reader@example.com' })).toBe('ok');
    expect(await signin.start({ email: 'nobody@example.com' })).toBe('ok');
    expect(db.rows).toHaveLength(2);
    clock.t += 10 * MIN + 24 * HOUR - 1;
    await signin.purge();
    expect(db.rows).toHaveLength(2);
    clock.t += 2;
    await signin.purge();
    expect(db.rows).toHaveLength(0);
  });

  it('survives a failing send', async () => {
    const logError = vi.fn();
    const { signin } = setup({ send: async () => { throw new Error('partner down'); }, logError });
    expect(await signin.start({ email: 'reader@example.com' })).toBe('ok');
    await signin.drain();
    expect(logError).toHaveBeenCalledWith(expect.stringContaining('partner down'));
    expect(logError.mock.calls[0][0]).not.toContain('reader@example.com');
  });
});

describe('signin verify', () => {
  it('round trips: the mailed code returns the Stripe customer id', async () => {
    const { signin, codeOf } = setup();
    await signin.start({ email: 'reader@example.com' });
    await signin.drain();
    const out = await signin.verify({ email: 'Reader@example.com', code: codeOf() });
    expect(out).toEqual({ customerId: 'cus_123' });
    expect(RESPONSES.customer).toBeUndefined();
  });

  it('refuses a wrong code and counts attempts, locking at 5', async () => {
    const { signin, codeOf, db } = setup();
    await signin.start({ email: 'reader@example.com' });
    await signin.drain();
    const good = codeOf();
    const bad = good === '000000' ? '000001' : '000000';
    for (let i = 0; i < 5; i++) expect(await signin.verify({ email: 'reader@example.com', code: bad })).toEqual({ error: 'code_wrong' });
    expect(db.rows[0].attempts).toBe(5);
    // locked: even the right code is refused now
    expect(await signin.verify({ email: 'reader@example.com', code: good })).toEqual({ error: 'code_expired' });
  });

  it('accepts the right code on the 5th attempt', async () => {
    const { signin, codeOf } = setup();
    await signin.start({ email: 'reader@example.com' });
    await signin.drain();
    const good = codeOf();
    const bad = good === '000000' ? '000001' : '000000';
    for (let i = 0; i < 4; i++) await signin.verify({ email: 'reader@example.com', code: bad });
    expect(await signin.verify({ email: 'reader@example.com', code: good })).toEqual({ customerId: 'cus_123' });
  });

  it('expires after 10 minutes', async () => {
    const { signin, codeOf, clock } = setup();
    await signin.start({ email: 'reader@example.com' });
    await signin.drain();
    clock.t += 10 * MIN + 1;
    expect(await signin.verify({ email: 'reader@example.com', code: codeOf() })).toEqual({ error: 'code_expired' });
  });

  it('is still valid just inside 10 minutes', async () => {
    const { signin, codeOf, clock } = setup();
    await signin.start({ email: 'reader@example.com' });
    await signin.drain();
    clock.t += 10 * MIN - 1000;
    expect(await signin.verify({ email: 'reader@example.com', code: codeOf() })).toEqual({ customerId: 'cus_123' });
  });

  it('is single use', async () => {
    const { signin, codeOf } = setup();
    await signin.start({ email: 'reader@example.com' });
    await signin.drain();
    const code = codeOf();
    expect(await signin.verify({ email: 'reader@example.com', code })).toEqual({ customerId: 'cus_123' });
    expect(await signin.verify({ email: 'reader@example.com', code })).toEqual({ error: 'code_expired' });
  });

  it('two racing verifies of one code yield one success', async () => {
    const { signin, codeOf } = setup();
    await signin.start({ email: 'reader@example.com' });
    await signin.drain();
    const code = codeOf();
    const outs = await Promise.all([
      signin.verify({ email: 'reader@example.com', code }),
      signin.verify({ email: 'reader@example.com', code }),
    ]);
    expect(outs.filter((o) => o.customerId)).toHaveLength(1);
  });

  // The partner mailer drops a second mail to one address within 10 minutes (and says ok),
  // so a resend can leave only the first mail in the inbox: its code must still work.
  it('an earlier code still works after a resend', async () => {
    const { signin, codeOf, sent } = setup();
    await signin.start({ email: 'reader@example.com' });
    await signin.start({ email: 'reader@example.com' });
    await signin.drain();
    expect(sent).toHaveLength(2);
    expect(await signin.verify({ email: 'reader@example.com', code: codeOf(0) })).toEqual({ customerId: 'cus_123' });
  });

  it('the newest code works too, and spending one code spends them all', async () => {
    const { signin, codeOf } = setup({ randomInt: (() => { let n = 100000; return () => n++; })() });
    await signin.start({ email: 'reader@example.com' });
    await signin.start({ email: 'reader@example.com' });
    await signin.drain();
    expect(await signin.verify({ email: 'reader@example.com', code: codeOf(1) })).toEqual({ customerId: 'cus_123' });
    expect(await signin.verify({ email: 'reader@example.com', code: codeOf(0) })).toEqual({ error: 'code_expired' });
  });

  // Several live codes must not buy more guesses: a wrong guess costs every live code one.
  it('a wrong guess spends an attempt on every live code', async () => {
    const { signin, codeOf, db } = setup({ randomInt: (() => { let n = 300000; return () => n++; })() });
    await signin.start({ email: 'reader@example.com' });
    await signin.start({ email: 'reader@example.com' });
    await signin.drain();
    for (let i = 0; i < 5; i++) expect(await signin.verify({ email: 'reader@example.com', code: '999999' })).toEqual({ error: 'code_wrong' });
    expect(db.rows.map((r) => r.attempts)).toEqual([5, 5]);
    expect(await signin.verify({ email: 'reader@example.com', code: codeOf(0) })).toEqual({ error: 'code_expired' });
  });

  it('an expired earlier code does not ride along with a live newer one', async () => {
    const { signin, codeOf, clock } = setup({ randomInt: (() => { let n = 200000; return () => n++; })() });
    await signin.start({ email: 'reader@example.com' });
    await signin.drain();
    clock.t += 10 * MIN + 1;
    await signin.start({ email: 'reader@example.com' });
    await signin.drain();
    expect(await signin.verify({ email: 'reader@example.com', code: codeOf(0) })).toEqual({ error: 'code_wrong' });
  });

  it('never accepts a code minted for another address', async () => {
    const { signin, codeOf } = setup({ customers: { 'a@example.com': 'cus_a', 'b@example.com': 'cus_b' } });
    await signin.start({ email: 'a@example.com' });
    await signin.drain();
    const out = await signin.verify({ email: 'b@example.com', code: codeOf() });
    expect(out.customerId).toBeUndefined();
  });

  it('rejects malformed codes without a customer id', async () => {
    for (const code of [undefined, '', '12345', '1234567', 'abcdef', 123456, { $ne: 1 }, '12 456']) {
      const { signin } = setup();
      await signin.start({ email: 'reader@example.com' });
      const out = await signin.verify({ email: 'reader@example.com', code });
      expect(out.customerId).toBeUndefined();
      expect(out.error).toBe('code_wrong');
    }
  });

  it('an unknown address cannot be told apart from a known one at any step', async () => {
    const known = setup();
    const unknown = setup();
    await known.signin.start({ email: 'reader@example.com' });
    await unknown.signin.start({ email: 'nobody@example.com' });
    const steps = [];
    for (const s of [known, unknown]) {
      const email = s === known ? 'reader@example.com' : 'nobody@example.com';
      const seq = [];
      for (let i = 0; i < 6; i++) seq.push(await s.signin.verify({ email, code: '000000' }));
      steps.push(JSON.stringify(seq));
    }
    expect(steps[0]).toBe(steps[1]);
    // never requested at all answers the same as a spent/expired one, for both
    const fresh = await known.signin.verify({ email: 'never@example.com', code: '123456' });
    expect(fresh).toEqual({ error: 'code_expired' });
  });

  it('a correct code for a customer who no longer exists yields no id', async () => {
    const customers = { 'reader@example.com': 'cus_123' };
    const { signin, codeOf } = setup({ customers });
    await signin.start({ email: 'reader@example.com' });
    await signin.drain();
    delete customers['reader@example.com'];
    const out = await signin.verify({ email: 'reader@example.com', code: codeOf() });
    expect(out).toEqual({ error: 'code_wrong' });
  });

  it('maps outcomes to HTTP statuses', () => {
    expect(RESPONSES.code_wrong[0]).toBe(401);
    expect(RESPONSES.code_expired[0]).toBe(410);
    expect(RESPONSES.rate_limited).toEqual([429, { error: 'rate_limited' }]);
  });

  it('draws codes from a secure uniform 6-digit space', async () => {
    const random = vi.fn(() => 7);
    const { signin, sent } = setup({ randomInt: random });
    await signin.start({ email: 'reader@example.com' });
    await signin.drain();
    expect(random).toHaveBeenCalledWith(0, 1_000_000);
    expect(sent[0].text).toContain('000007');
  });
});

describe('signin mail', () => {
  const LANGS = Object.keys(require('../api/send-link-email.js').LOCALES);
  const HERO = 'https://mailvaultapp.com/assets/email/signin-code.jpg';
  const ICON = 'https://mailvaultapp.com/assets/email/mailvault-icon.png';
  it.each(LANGS)('%s has subject, code in both parts, no em dash, only the two hosted pictures', (lang) => {
    const { subject, text, html } = mail.buildSigninCodeEmail(lang, '482913');
    expect(subject.length).toBeGreaterThan(5);
    expect(text).toContain('482913');
    expect(html).toContain('482913');
    for (const s of [subject, text, html]) expect(s).not.toContain('—');
    const remote = html.match(/(?:src|href)=["'][^"']*["']|url\(|<link|http:\/\//gi) || [];
    expect(remote).toEqual([`src="${ICON}"`, `src="${HERO}"`]);
    expect(html).toMatch(/<img [^>]*alt="[^"]{10,}"/);
    expect(subject).not.toContain('482913');
  });
  // Desktop signs in with this mail too: the copy may not send anyone to a phone.
  it.each(LANGS)('%s never says phone, and says MailVault can fill the code in', (lang) => {
    const c = mail.COPY[lang === 'pt-BR' ? 'pt-br' : lang] || mail.COPY[lang];
    const { text } = mail.buildSigninCodeEmail(lang, '482913');
    expect(text).not.toMatch(/phone|Handy|téléphone|teléfono|telefono|スマートフォン|휴대폰|手机|celular/i);
    expect(text).toContain(c.autofill);
  });
  // A reader with two codes thought they had bought Premium twice: the mail says what a code is.
  it.each(LANGS)('%s explains the code is a sign-in, not a purchase or a second account', (lang) => {
    const c = mail.COPY[lang === 'pt-BR' ? 'pt-br' : lang] || mail.COPY[lang];
    const { text, html } = mail.buildSigninCodeEmail(lang, '482913');
    for (const key of ['whatTitle', 'whatIs', 'whatEvery']) {
      expect(typeof c[key], key).toBe('string');
      expect(c[key].length, key).toBeGreaterThan(5);
      expect(c[key], key).not.toContain('—');
      expect(text).toContain(c[key]);
      expect(html).toContain(require('../api/send-link-email.js').escapeHtml(c[key]));
    }
  });
  it('English explanation says it is not a payment and opens the same Premium', () => {
    const { text } = mail.buildSigninCodeEmail('en', '482913');
    expect(text).toContain("It isn't a payment, and it doesn't create a new account or a second subscription.");
    expect(text).toContain('Every code opens the same Premium.');
  });
  it('fits a phone screen: fluid width, a picture that scales, a smaller code under 520px', () => {
    const { html } = mail.buildSigninCodeEmail('en', '482913');
    expect(html).toContain('name="viewport"');
    expect(html).toMatch(/max-width:\s*520px/);
    expect(html).toMatch(/<img [^>]*style="[^"]*width:100%;[^"]*height:auto/);
    expect(html).toMatch(/@media only screen and \(max-width: 520px\)[\s\S]*\.mv-code \{ font-size: 28px/);
  });
  it('the pictures it links are in the site, and small', () => {
    const { existsSync, statSync } = require('node:fs');
    const path = require('node:path');
    for (const name of ['signin-code.jpg', 'mailvault-icon.png']) {
      const file = path.join(__dirname, '..', 'assets', 'email', name);
      expect(existsSync(file), name).toBe(true);
      expect(statSync(file).size, name).toBeLessThan(150 * 1024);
    }
  });
  // The icon is the app's own (Tauri bundle icon), not a look-alike.
  it('the icon is the app icon', () => {
    const { readFileSync } = require('node:fs');
    const path = require('node:path');
    const ours = readFileSync(path.join(__dirname, '..', 'assets', 'email', 'mailvault-icon.png'));
    const site = readFileSync(path.join(__dirname, '..', 'icon-128.png'));
    expect(ours.equals(site)).toBe(true);
  });
  it('localizes and falls back to English', () => {
    const subjects = LANGS.map((l) => mail.buildSigninCodeEmail(l, '111111').subject);
    expect(new Set(subjects).size).toBe(LANGS.length);
    expect(mail.buildSigninCodeEmail('xx', '111111')).toEqual(mail.buildSigninCodeEmail('en', '111111'));
  });
});

// Nothing to type (2026-12-29): the mail's link opens the app and signs in.
describe('the link in the signin mail', () => {
  const EMAIL = 'reader@example.com';
  const TOKEN = 'abcdefghijklmnopabcdefghijklmnop';
  const LANGS = Object.keys(require('../api/send-link-email.js').LOCALES);
  const { signinOpenPage } = require('../api/signin-open.js');
  const linkIn = (html) => /<a href="([^"]+)"/.exec(html)[1];

  it('mails a customer a link with a token as short-lived as the code', async () => {
    const mintToken = vi.fn(async () => TOKEN);
    const { signin, sent } = setup({ mintToken });
    await signin.start({ email: ' Reader@Example.com', lang: 'de' });
    await signin.drain();
    expect(mintToken).toHaveBeenCalledExactlyOnceWith(EMAIL, 1, 10 * MIN);
    expect(linkIn(sent[0].html)).toBe(`https://mailvaultapp.com/api/billing/signin/open?lang=de#${TOKEN}`);
    expect(sent[0].text).toContain(linkIn(sent[0].html));
  });

  it('makes no token for an unknown address', async () => {
    const mintToken = vi.fn();
    const { signin } = setup({ mintToken });
    await signin.start({ email: 'nobody@example.com' });
    await signin.drain();
    expect(mintToken).not.toHaveBeenCalled();
  });

  it('mails the code alone when no token could be made', async () => {
    const { signin, sent, codeOf } = setup({ mintToken: async () => { throw new Error('db'); } });
    await signin.start({ email: EMAIL });
    await signin.drain();
    expect(sent[0].html).not.toContain('<a ');
    expect(await signin.verify({ email: EMAIL, code: codeOf() })).toEqual({ customerId: 'cus_123' });
  });

  it.each(LANGS)('%s: one link, its words in the language, on the page too', (lang) => {
    const c = mail.COPY[lang];
    const { html, text } = mail.buildSigninCodeEmail(lang, '482913', null, TOKEN);
    expect(html.match(/<a /g)).toHaveLength(1);
    const page = signinOpenPage(lang);
    for (const key of ['open', 'openHint', 'openAgain', 'approve', 'approveHint', 'openHere', 'done', 'gone', 'noneSubject', 'none', 'noneHint']) {
      expect(c[key], key).not.toContain('—');
      if (lang !== 'en') expect(c[key], key).not.toBe(mail.COPY.en[key]);
    }
    expect(text).toContain(c.openHint);
    expect(page).toContain(c.open);
    expect(page).not.toContain('—');
    expect(page).toContain('noindex');
  });

  function visit(hash, fetch) {
    const { JSDOM } = require('jsdom');
    const opened = [];
    const html = signinOpenPage('en');
    const dom = new JSDOM(html.replace('location.href =', 'opened ='), {
      url: `https://mailvaultapp.com/api/billing/signin/open${hash}`, runScripts: 'dangerously', beforeParse: (w) => { w.fetch = fetch; },
    });
    if (dom.window.opened) opened.push(dom.window.opened);
    const el = (id) => dom.window.document.getElementById(id);
    return { opened, button: el('open'), el };
  }
  const APP = `mailvault://activate?token=${TOKEN}`;
  it('on the kind of device that asked, the page opens the app, and keeps a button for it', () => {
    const { opened, button, el } = visit(`#${TOKEN}.K7Q2.linux`);
    expect(opened).toEqual([APP]);
    expect([button.hidden, button.href, el('wait').hidden]).toEqual([false, APP, true]);
  });
  it('from an app that does not say what asked, nothing happens without a press', () => {
    const { opened, button, el } = visit(`#${TOKEN}`);
    expect([opened, button.hidden, button.href, el('wait').hidden]).toEqual([[], false, APP, true]);
  });
  it('on another device it logs in the one that waits, on a press, next to the ref that one shows', async () => {
    const calls = [];
    const answers = [{ ok: false, status: 500 }, { ok: true, status: 200 }];
    const { opened, button, el } = visit(`#${TOKEN}.K7Q2.ios`, async (url, o) => { calls.push([url, JSON.parse(o.body)]); return answers.shift(); });
    expect([opened, calls, el('wait').hidden, el('ref').textContent]).toEqual([[], [], false, 'K7Q2']);
    expect([button.hidden, button.textContent]).toEqual([false, mail.COPY.en.openHere]);
    el('approve').click();
    await vi.waitFor(() => expect(el('approve').disabled).toBe(false));
    el('approve').click();
    await vi.waitFor(() => expect(el('note').textContent).toBe(mail.COPY.en.done));
    expect(calls).toEqual(Array(2).fill(['/api/billing/signin/approve', { token: TOKEN }]));
    expect([el('wait').hidden, button.hidden]).toEqual([true, true]);
  });
  it('a used link says so', async () => {
    const { el } = visit(`#${TOKEN}.K7Q2.ios`, async () => ({ ok: false, status: RESPONSES.code_expired[0] }));
    el('approve').click();
    await vi.waitFor(() => expect(el('note').textContent).toBe(mail.COPY.en.gone));
  });
  it('the page opens nothing for anything but a token', () => {
    for (const hash of ['', '#', '#short', '#%22%3E%3Cimg%20src%3Dx%3E%3Cimg%20src%3Dx%3E']) {
      const { opened, button } = visit(hash);
      expect([opened, button.hidden]).toEqual([[], true]);
    }
  });
});

describe('a device waiting for its mail to be opened elsewhere', () => {
  const EMAIL = 'reader@example.com';
  const WAIT = 'w'.repeat(64);
  const waiting = { waiting: true };
  function tokens(opts) {
    const minted = new Map();
    return setup({
      mintToken: async (_, request) => { const token = `token${request}`.padEnd(32, 'x'); minted.set(token, request); return token; },
      redeemToken: async (token) => { const request = minted.get(token) ?? null; minted.delete(token); return request; },
      ...opts,
    });
  }
  const tokenIn = (m) => /#([^."]+)/.exec(/<a href="([^"]+)"/.exec(m.html)[1])[1];

  it('is let in once the link is approved, once', async () => {
    const { signin, sent, db } = tokens();
    await signin.start({ email: EMAIL, requestId: 'K7Q2', wait: WAIT, platform: 'ios' });
    await signin.drain();
    expect(sent[0].html).toContain('.K7Q2.ios"');
    expect(JSON.stringify(db.rows)).not.toContain(WAIT);
    expect(await signin.wait({ waits: [WAIT] })).toEqual(waiting);
    expect(await signin.approve({ token: tokenIn(sent[0]) })).toBe('ok');
    expect(await signin.approve({ token: tokenIn(sent[0]) })).toBe('code_expired');
    expect(await signin.wait({ waits: ['x'.repeat(64)] })).toEqual(waiting);
    expect(await signin.wait({ waits: ['x'.repeat(64), WAIT] })).toEqual({ customerId: 'cus_123' });
    expect(await signin.wait({ waits: [WAIT] })).toEqual(waiting);
  });

  it('an approval is as short-lived as the code', async () => {
    const { signin, sent, clock } = tokens();
    await signin.start({ email: EMAIL, requestId: 'K7Q2', wait: WAIT, platform: 'ios' });
    await signin.drain();
    await signin.approve({ token: tokenIn(sent[0]) });
    clock.t += 10 * MIN;
    expect(await signin.wait({ waits: [WAIT] })).toEqual(waiting);
  });

  it('a device that logged in with the code is not waiting any more', async () => {
    const { signin, sent, codeOf } = tokens();
    await signin.start({ email: EMAIL, requestId: 'K7Q2', wait: WAIT, platform: 'ios' });
    await signin.drain();
    await signin.verify({ email: EMAIL, code: codeOf(), requestIds: ['K7Q2'] });
    expect(await signin.approve({ token: tokenIn(sent[0]) })).toBe('code_expired');
  });

  it('says nothing about an unknown address, and takes no malformed secret', async () => {
    const { signin } = tokens();
    expect(await signin.start({ email: 'nobody@example.com', requestId: 'K7Q2', wait: WAIT, platform: 'ios' })).toBe('ok');
    expect(await signin.wait({ waits: [WAIT] })).toEqual(waiting);
    for (const waits of [undefined, 'x', [1, null, 'short']]) expect(await signin.wait({ waits })).toEqual(waiting);
    expect(await signin.start({ email: EMAIL, wait: 'short' })).toBe('invalid');
  });

  it('a platform that is none of ours is left out of the link', async () => {
    const { signin, sent } = tokens();
    await signin.start({ email: EMAIL, requestId: 'K7Q2', wait: WAIT, platform: '"><script>' });
    await signin.drain();
    expect(sent[0].html).toMatch(/#[^."]+"/);
  });

  it('the routes are there, and the waiting one is outside the general limit', () => {
    const server = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'api', 'server.js'), 'utf8');
    expect(server).toMatch(/signinCode\.start\(\{[^}]*wait, platform/);
    expect(server).toContain("app.post('/api/billing/signin/approve'");
    expect(server).toContain("app.post('/api/billing/signin/wait', signinWaitLimiter");
    expect(server).toMatch(/skip: .*'\/api\/billing\/signin\/wait'/);
  });
});

describe('signin start route', () => {
  const server = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'api', 'server.js'), 'utf8');
  // Without Retry-After the app locks every billing call for a minute and the user retries in a loop.
  it('tells a limited address when to try again', () => {
    const route = server.slice(server.indexOf("app.post('/api/billing/signin/start'"), server.indexOf("app.post('/api/billing/signin/verify'"));
    expect(route).toMatch(/outcome === 'limited'[\s\S]*set\('Retry-After'/);
  });
});

// Several devices can wait for a code for one address at once (desktop and phone, two phones). Each
// start carries a request ref the device made; the mail's subject names it, so each device's
// watcher reads only its own mail, and verifying with the ref spends only that device's code.
describe('request-scoped sign-in codes', () => {
  const EMAIL = 'reader@example.com';
  const seq = () => (() => { let n = 400000; return () => n++; })();
  const codeIn = (mailed) => mailed.text.match(/\b(\d{6})\b/)[1];

  it('stores the ref with the code and names it in the subject', async () => {
    const { signin, sent, db } = setup();
    expect(await signin.start({ email: EMAIL, lang: 'de', requestId: 'K7Q2' })).toBe('ok');
    await signin.drain();
    expect(db.rows[0].request_id).toBe('K7Q2');
    expect(sent[0].subject).toBe(`${mail.COPY.de.subject} · K7Q2`);
    expect(sent[0].subject).not.toMatch(/\d{6}/);
  });

  it('a start without a ref mails the subject as before', async () => {
    const { signin, sent, db } = setup();
    await signin.start({ email: EMAIL });
    await signin.drain();
    expect(db.rows[0].request_id).toBeNull();
    expect(sent[0].subject).toBe(mail.COPY.en.subject);
  });

  it('refuses a malformed ref without a row or a mail', async () => {
    for (const requestId of ['k7q2', 'K7Q', 'K7Q2X', 'O0I1', '2345', 'K7 2', 42, { $ne: 1 }]) {
      const { signin, sent, db } = setup();
      expect(await signin.start({ email: EMAIL, requestId }), String(requestId)).toBe('invalid');
      await signin.drain();
      expect(sent).toHaveLength(0);
      expect(db.rows).toHaveLength(0);
    }
    expect(RESPONSES.invalid).toEqual([400, { error: 'invalid_request' }]);
  });

  it('each device gets its own mail, even within the partner mailer\'s repeat window', async () => {
    const { signin, sent } = setup({ randomInt: seq() });
    await signin.start({ email: EMAIL, requestId: 'AAAA' });
    await signin.start({ email: EMAIL, requestId: 'BBB2' });
    await signin.drain();
    expect(new Set(sent.map((m) => m.subject)).size).toBe(2);
  });

  it('a device verifies with its ref and leaves the other device\'s code live', async () => {
    const { signin, sent, db } = setup({ randomInt: seq() });
    await signin.start({ email: EMAIL, requestId: 'AAAA' });
    await signin.start({ email: EMAIL, requestId: 'BBB2' });
    await signin.drain();
    const [a, b] = sent.map(codeIn);
    expect(await signin.verify({ email: EMAIL, code: b, requestIds: ['BBB2'] })).toEqual({ customerId: 'cus_123' });
    expect(db.rows.find((r) => r.request_id === 'AAAA').used_at).toBeNull();
    expect(await signin.verify({ email: EMAIL, code: a, requestIds: ['AAAA'] })).toEqual({ customerId: 'cus_123' });
  });

  it('a single requestId string works like a list of one', async () => {
    const { signin, sent } = setup({ randomInt: seq() });
    await signin.start({ email: EMAIL, requestId: 'AAAA' });
    await signin.drain();
    expect(await signin.verify({ email: EMAIL, code: codeIn(sent[0]), requestId: 'AAAA' })).toEqual({ customerId: 'cus_123' });
  });

  it('never accepts another request\'s code', async () => {
    const { signin, sent } = setup({ randomInt: seq() });
    await signin.start({ email: EMAIL, requestId: 'AAAA' });
    await signin.start({ email: EMAIL, requestId: 'BBB2' });
    await signin.drain();
    const a = codeIn(sent[0]);
    expect(await signin.verify({ email: EMAIL, code: a, requestIds: ['BBB2'] })).toEqual({ error: 'code_wrong' });
  });

  it('a resend\'s earlier code still works, and spending one spends the device\'s others', async () => {
    const { signin, sent, db } = setup({ randomInt: seq() });
    await signin.start({ email: EMAIL, requestId: 'AAAA' });
    await signin.start({ email: EMAIL, requestId: 'AAA2' });
    await signin.start({ email: EMAIL, requestId: 'CCCC' });
    await signin.drain();
    expect(await signin.verify({ email: EMAIL, code: codeIn(sent[0]), requestIds: ['AAAA', 'AAA2'] })).toEqual({ customerId: 'cus_123' });
    expect(db.rows.filter((r) => r.used_at != null).map((r) => r.request_id).sort()).toEqual(['AAA2', 'AAAA']);
    expect(await signin.verify({ email: EMAIL, code: codeIn(sent[1]), requestIds: ['AAA2'] })).toEqual({ error: 'code_expired' });
    expect(await signin.verify({ email: EMAIL, code: codeIn(sent[2]), requestIds: ['CCCC'] })).toEqual({ customerId: 'cus_123' });
  });

  it('an old client (no ref) cannot spend a code another device asked for by ref', async () => {
    const { signin, sent, db } = setup({ randomInt: seq() });
    await signin.start({ email: EMAIL, requestId: 'AAAA' });
    await signin.drain();
    const a = codeIn(sent[0]);
    // Nothing of its own is live: expired, as for a code never asked for.
    expect(await signin.verify({ email: EMAIL, code: a })).toEqual({ error: 'code_expired' });
    expect(db.rows[0].used_at).toBeNull();
    expect(await signin.verify({ email: EMAIL, code: a, requestIds: ['AAAA'] })).toEqual({ customerId: 'cus_123' });
  });

  it('an old client\'s code works without a ref and spends only codes asked for without one', async () => {
    const { signin, sent, db } = setup({ randomInt: seq() });
    await signin.start({ email: EMAIL });
    await signin.start({ email: EMAIL, requestId: 'BBB2' });
    await signin.start({ email: EMAIL });
    await signin.drain();
    expect(await signin.verify({ email: EMAIL, code: codeIn(sent[0]) })).toEqual({ customerId: 'cus_123' });
    expect(db.rows.map((r) => r.used_at != null)).toEqual([true, false, true]);
    expect(await signin.verify({ email: EMAIL, code: codeIn(sent[1]), requestIds: ['BBB2'] })).toEqual({ customerId: 'cus_123' });
  });

  it('a wrong guess from any device still costs every live code an attempt', async () => {
    const { signin, sent, db } = setup({ randomInt: seq() });
    await signin.start({ email: EMAIL, requestId: 'AAAA' });
    await signin.start({ email: EMAIL, requestId: 'BBB2' });
    await signin.drain();
    for (let i = 0; i < 5; i++) await signin.verify({ email: EMAIL, code: '999999', requestIds: ['AAAA'] });
    expect(db.rows.map((r) => r.attempts)).toEqual([5, 5]);
    expect(await signin.verify({ email: EMAIL, code: codeIn(sent[1]), requestIds: ['BBB2'] })).toEqual({ error: 'code_expired' });
  });

  it('ignores malformed refs in verify', async () => {
    const { signin, sent } = setup({ randomInt: seq() });
    await signin.start({ email: EMAIL, requestId: 'AAAA' });
    await signin.drain();
    const a = codeIn(sent[0]);
    for (const requestIds of [['aaaa'], 'nope', [{ $ne: 1 }], Array(20).fill('AAAA')]) {
      expect((await signin.verify({ email: EMAIL, code: a, requestIds })).customerId, JSON.stringify(requestIds)).toBeUndefined();
    }
  });

  it('the routes pass the ref through, and the table gains its column on a live database', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const server = fs.readFileSync(path.join(__dirname, '..', 'api', 'server.js'), 'utf8');
    const start = server.slice(server.indexOf("app.post('/api/billing/signin/start'"), server.indexOf("app.post('/api/billing/signin/verify'"));
    expect(start).toMatch(/signinCode\.start\(\{[^}]*requestId/);
    const verify = server.slice(server.indexOf("app.post('/api/billing/signin/verify'"));
    expect(verify.slice(0, 600)).toMatch(/signinCode\.verify\(\{[^}]*requestIds?/);
    const db = fs.readFileSync(path.join(__dirname, '..', 'api', 'database.js'), 'utf8');
    // CREATE TABLE IF NOT EXISTS never changes an existing table: the column comes by ALTER, once.
    expect(db).toMatch(/addColumns\(db, 'billing_signin_codes', \{\s+request_id/);
    expect(db).toMatch(/ALTER TABLE \$\{table\} ADD COLUMN/);
  });
});

// The request ref column comes by ALTER on a table made before it. Two servers booting at once
// can both try: the second's "Duplicate column" is fine. Any other failure stops the boot loudly,
// rather than leave every new sign-in failing to insert (no code mailed, nothing said).
describe('the request ref migration', () => {
  const { addSigninRequestColumn } = require('../api/database.js');
  const db = (present, alter) => {
    const calls = [];
    return {
      calls,
      async execute(sql) {
        calls.push(sql);
        if (/information_schema/.test(sql)) return [present ? ['request_id', 'wait_hash', 'approved_at'].map((COLUMN_NAME) => ({ COLUMN_NAME })) : [], []];
        if (/^ALTER TABLE/.test(sql)) return alter();
        throw new Error(`unexpected SQL: ${sql}`);
      },
    };
  };
  it('adds the column once, and not again', async () => {
    expect(typeof addSigninRequestColumn).toBe('function');
    const missing = db(false, async () => [{}, []]);
    await addSigninRequestColumn(missing);
    expect(missing.calls.filter((q) => q.startsWith('ALTER TABLE billing_signin_codes ADD COLUMN request_id'))).toHaveLength(1);
    const present = db(true, async () => { throw new Error('no ALTER expected'); });
    await addSigninRequestColumn(present);
  });
  it('takes a concurrent boot\'s duplicate column, and fails loudly on anything else', async () => {
    expect(typeof addSigninRequestColumn).toBe('function');
    const dup = Object.assign(new Error("Duplicate column name 'request_id'"), { code: 'ER_DUP_FIELDNAME', errno: 1060 });
    await expect(addSigninRequestColumn(db(false, async () => { throw dup; }))).resolves.toBeUndefined();
    const denied = Object.assign(new Error('ALTER command denied'), { code: 'ER_TABLEACCESS_DENIED_ERROR', errno: 1142 });
    await expect(addSigninRequestColumn(db(false, async () => { throw denied; }))).rejects.toThrow(/request_id/);
  });
});

