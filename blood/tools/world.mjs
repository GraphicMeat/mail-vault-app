// A whole MailVault world that reaches nobody: two made-up accounts on MailVault's own mock servers, a real daemon in an
// empty home, and this program in a window without a screen. Used by actions.mjs. Linux, with Xvfb, xdotool and ImageMagick.
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

export const sleep = ms => new Promise(r => setTimeout(r, ms));
const id = n => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;
export const ACCOUNTS = [{ id: id(1), name: 'Ann Made', email: 'ann@mock.test' }, { id: id(2), name: 'Ben Made', email: 'ben@mock.test' }];

/** Hands on what it gets and keeps every mail that went through whole. */
function tap(target) {
  const mails = [];
  const server = net.createServer(client => {
    const up = net.connect(target, '127.0.0.1');
    let text = '';
    client.on('data', d => { up.write(d); text += d; let at; while ((at = text.indexOf('\r\n.\r\n')) >= 0) { mails.push(text.slice(0, at)); text = text.slice(at + 5); } });
    up.on('data', d => client.write(d));
    for (const [a, b] of [[client, up], [up, client]]) { a.on('error', () => {}); a.on('close', () => b.destroy()); }
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ port: server.address().port, mails, stop: () => server.close() })));
}

/** `o`: app (mail-vault-app's folder), daemon, mock, program, out, display, settings, args. */
export async function world(o) {
  const app = resolve(o.app), e2e = `${app}/tests/e2e/`;
  const { mockAccount, seedAccounts, appDataDir, mailbox, attachmentMessage } = await import(`${e2e}mockImap.js`);
  const { startFaultProxy } = await import(`${e2e}qaFixtures.js`);
  const { ImapFlow } = createRequire(`${app}/package.json`)('imapflow');
  const home = mkdtempSync('/tmp/mvw-');
  mkdirSync(o.out, { recursive: true });
  const kids = [], boxes = [], seeded = [];
  for (const a of ACCOUNTS) {
    const box = (name, count, more = {}) => mailbox(name, count, { owner: a.email, ...more });
    const of = use => ({ attrs: ['\\HasNoChildren', `\\${use}`] });
    const inbox = box('INBOX', 0);
    // Newest first in the list: "Letter 01" on top. Nobody answered anybody, so each stands alone.
    const all = box('INBOX', 14, { subjectPrefix: 'Letter' }).messages;
    all.forEach((m, i) => {
      m.flags = [];
      m.raw = m.raw.replace(/^Subject: .*$/m, `Subject: ${a.name.split(' ')[0]} letter ${String(14 - i).padStart(2, '0')}`);
      // Ann's are the newer ones.
      if (a === ACCOUNTS[0]) { m.raw = m.raw.replace(/ Jan 2026/, ' Feb 2026'); m.internal_date = m.internal_date.replace('-Jan-', '-Feb-'); }
    });
    // Ann's last one has two files.
    if (a === ACCOUNTS[0]) all[0].raw = attachmentMessage({ uid: 1, to: a.email, from: 'Sender 1 <sender1@example.com>', subject: 'Ann letter 14', date: 'Sun, 01 Feb 2026 12:00:00 +0000' });
    Object.assign(inbox, { messages: all, uid_next: 15, highest_modseq: 15 });
    const state = { mailboxes: [inbox, box('Sent', 1, { ...of('Sent'), sentByOwner: true }), box('Archive', 1, of('Archive')), box('Drafts', 0, of('Drafts')), box('Trash', 0, of('Trash')), box('Junk', 1, of('Junk')), box('Projects', 1)] };
    const mock = spawn(o.mock, { stdio: ['pipe', 'pipe', 'ignore'] });
    kids.push(mock);
    const port = await new Promise((r, no) => { let s = ''; mock.on('error', no); mock.stdout.on('data', d => { s += d; if (s.includes('}')) r(JSON.parse(s.split('\n')[0])); }); mock.stdin.end(JSON.stringify({ state })); });
    const sent = await tap(port.smtpPort);
    const imap = await startFaultProxy({ target: port.port }), smtp = await startFaultProxy({ target: sent.port });
    boxes.push({ ...a, port: port.port, imap, smtp, sent });
    seeded.push(mockAccount({ ...a, port: imap.port, smtpPort: smtp.port }));
  }
  const data = appDataDir(home);
  seedAccounts(home, seeded);
  const settings = { onboardingComplete: true, sendDelay: 0, undoSendEnabled: true, undoSendDelay: 5, reduceMotion: true,
    billingProfile: { hasSubscription: true, premiumAccess: true, status: 'active', clientAccessGranted: true }, ...o.settings };
  const choose = more => { Object.assign(settings, more); writeFileSync(`${data}/frontend-settings.json`, JSON.stringify({ 'mailvault-settings': { version: 24, state: settings } })); };
  choose({});
  const env = { ...process.env, HOME: home, DISPLAY: o.display, MAILVAULT_TEST_CREDENTIALS: `${data}/test-credentials.json`, MAILVAULT_TEST_KEYCHAIN: `${home}/keychain.json`, MAILVAULT_IMAP_PLAINTEXT: '1', MAILVAULT_SMTP_PLAINTEXT: '1' };
  for (const k of Object.keys(env)) if (/^https?_proxy$/i.test(k)) delete env[k];

  const run = (file, args, log) => { const to = openSync(`${o.out}/${log}`, 'a'); const p = spawn(file, args, { env, stdio: ['ignore', to, to] }); kids.push(p); return p; };
  const w = { home, data, boxes, choose, daemon: null, window: null };
  w.screen = run('Xvfb', [o.display, '-screen', '0', '1440x900x24'], 'xvfb.log');
  w.boot = () => { w.daemon = run(o.daemon, [], 'daemon.log'); };
  w.show = (args = o.args ?? []) => { w.window = run(o.program, ['--home', home, '--assets', 'assets', '--size', '1440x900', ...args], 'window.log'); };
  const ends = p => p?.exitCode === null && p.signalCode === null ? new Promise(r => { p.once('exit', r); p.kill(); setTimeout(() => p.kill('SIGKILL'), 5000).unref(); }) : null;
  w.close = () => ends(w.window);
  w.stop = async () => { await ends(w.window); await ends(w.daemon); for (const k of kids) k.kill(); for (const b of boxes) { b.imap.stop(); b.smtp.stop(); b.sent.stop(); } rmSync(home, { recursive: true, force: true }); };

  /** One question to the daemon, on a line of its own. */
  w.rpc = (method, params = {}) => new Promise((ok, no) => {
    const s = net.connect(`${home}/.mailvault/mv.sock`);
    let text = '';
    s.on('error', no);
    s.write(`${JSON.stringify({ token: readFileSync(`${home}/.mailvault/mv.token`, 'utf8').trim() })}\n`);
    s.on('data', d => {
      text += d;
      for (let at; (at = text.indexOf('\n')) >= 0; text = text.slice(at + 1)) {
        const row = JSON.parse(text.slice(0, at));
        if (row.result?.authenticated) s.write(`${JSON.stringify({ jsonrpc: '2.0', id: 7, method, params })}\n`);
        else if (row.error) { s.destroy(); no(Error(`${method}: ${row.error.message}`)); } else if (row.id === 7) { s.destroy(); ok(row.result); }
      }
    });
  });

  // ---- The person ----
  const x = (...a) => execFileSync('xdotool', a.map(String), { env });
  w.move = (px, py) => x('mousemove', px, py);
  w.click = async (px, py, button = 1, mods = []) => { for (const m of mods) x('keydown', m); x('mousemove', px, py); await sleep(120); x('click', button); for (const m of mods) x('keyup', m); await sleep(350); };
  w.key = async (...keys) => { for (const k of keys) { x('key', k); await sleep(200); } };
  w.type = async text => { x('type', '--delay', '20', text); await sleep(300); };
  w.drag = async (x1, y1, x2, y2) => { x('mousemove', x1, y1, 'mousedown', 1); for (let i = 1; i <= 12; i++) { x('mousemove', Math.round(x1 + (x2 - x1) * i / 12), Math.round(y1 + (y2 - y1) * i / 12)); await sleep(25); } x('mouseup', 1); await sleep(400); };
  w.shot = name => { execFileSync('import', ['-window', 'root', `${o.out}/${name}.png`], { env }); };

  // ---- What the servers hold ----
  /** { 'ann/INBOX': ['Ann letter 01 \\Seen', ..], 'ann/vault/INBOX': .., tags: ['Bills 1'], left: ['kim@x Hello'] }, past the faults. Of the vault
   *  what the person archived; what was only read is kept there too. */
  w.holds = async () => {
    const out = {};
    for (const b of boxes) {
      const c = new ImapFlow({ host: '127.0.0.1', port: b.port, secure: false, auth: { user: 'qa', pass: 'mock-password' }, logger: false });
      await c.connect();
      try {
        for (const m of await c.list()) {
          const lock = await c.getMailboxLock(m.path), rows = [];
          try { if (c.mailbox.exists) for await (const f of c.fetch('1:*', { flags: true, envelope: true })) rows.push([f.envelope.subject, ...[...f.flags].filter(g => g !== '\\Recent').sort()].join(' ')); } finally { lock.release(); }
          out[`${b.email.split('@')[0]}/${m.path}`] = rows.sort();
        }
      } finally { await c.logout(); }
      const root = `${data}/Maildir/${b.id}`;
      for (const box of existsSync(root) ? readdirSync(root) : []) {
        const cur = `${root}/${box}/cur`;
        for (const f of existsSync(cur) ? readdirSync(cur) : []) if (/,[A-Z]*A/.test(f)) (out[`${b.email.split('@')[0]}/vault/${box}`] ??= []).push(/^Subject: (.*?)\r?$/m.exec(readFileSync(`${cur}/${f}`, 'utf8'))[1]);
      }
    }
    if (w.daemon) for (const t of (await w.rpc('tags.list').catch(() => [])) ?? []) if (t.count) (out.tags ??= []).push(`${t.name} ${t.count}`);
    for (const m of w.sent()) (out.left ??= []).push(`${/^RCPT TO:<(.*?)>/m.exec(m)[1]} ${/^Subject: (.*?)\r?$/m.exec(m)[1]}`);
    return out;
  };
  w.sent = () => boxes.flatMap(b => b.sent.mails);
  return w;
}

/** What is gone and what is new between two `holds`. */
export function differs(was, now) {
  const out = [];
  for (const k of new Set([...Object.keys(was), ...Object.keys(now)])) {
    const left = [...now[k] ?? []];
    for (const r of was[k] ?? []) { const i = left.indexOf(r); if (i < 0) out.push(`- ${k}: ${r}`); else left.splice(i, 1); }
    for (const r of left) out.push(`+ ${k}: ${r}`);
  }
  return out.sort();
}
