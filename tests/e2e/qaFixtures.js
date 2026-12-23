/**
 * The mailboxes and the fault proxy behind `scripts/qa-app.mjs`, the QA copy of
 * MailVault on mock services. The e2e suites have their own fixtures
 * (wdio.conf.js); nothing here may be imported from a spec that counts them.
 */
import net from 'node:net';
import { mailbox, scenario, unreadableBody, unreachableMessage, vanishedMessage } from './mockImap.js';

const id = (n) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;

export const GRAPH_QA_ID = id(7);

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad = (n) => String(n).padStart(2, '0');
const internalDate = (d) => `${pad(d.getUTCDate())}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:00 +0000`;
const word = (text) => `=?UTF-8?B?${Buffer.from(text).toString('base64')}?=`;
/** Base64 body of any text, in lines a mail server accepts. */
const b64 = (text) => Buffer.from(text).toString('base64').replace(/.{76}/g, '$&\n');

/** One raw message. A `null` header is left out altogether. */
export function rawMessage({ headers = {}, body = '', html = null, parts = null, to, date = new Date(), messageId }) {
  const all = {
    From: 'Mon Mothma <mon@mock.test>',
    To: to,
    Subject: 'QA message',
    Date: date.toUTCString().replace('GMT', '+0000'),
    'Message-ID': messageId || `<qa-${date.getTime()}-${Math.random().toString(36).slice(2)}@mock.test>`,
    'MIME-Version': '1.0',
    ...headers,
  };
  const head = Object.entries(all).filter(([, v]) => v !== null).map(([k, v]) => `${k}: ${v}`);
  const text = (type, content) => [`Content-Type: ${type}; charset=UTF-8`, 'Content-Transfer-Encoding: base64', '', b64(content)];
  if (!parts) return [...head, ...(html === null ? text('text/plain', body) : text('text/html', html)), ''].join('\n');
  const mark = 'qa-part';
  return [
    ...head, `Content-Type: multipart/mixed; boundary="${mark}"`, '',
    `--${mark}`, ...(html === null ? text('text/plain', body) : text('text/html', html)),
    ...parts.flatMap((p) => [
      `--${mark}`, `Content-Type: ${p.type}; name="${p.name}"`, 'Content-Transfer-Encoding: base64',
      `Content-Disposition: attachment; filename="${p.name}"`, '', b64(p.content),
    ]),
    `--${mark}--`, '',
  ].join('\n');
}

/** The messages that break mail clients, newest first in the order written here. */
export function edgeMessages(to, now = Date.now()) {
  const long = 'A very long subject that keeps going well past any sensible width '.repeat(6).trim();
  const specs = [
    { key: 'no body', headers: { Subject: 'Edge: no body at all' }, empty: true },
    { key: 'no subject', headers: { Subject: null }, body: 'This message has no Subject header.' },
    { key: 'no sender', headers: { Subject: 'Edge: no From header', From: null }, body: 'Nobody sent this.' },
    { key: 'long', headers: { Subject: long, From: `"${'Extraordinarily Long Display Name '.repeat(5).trim()}" <${'long'.repeat(15)}@${'sub.'.repeat(20)}mock.test>` }, body: `${'unbrokenword'.repeat(80)}\n\nEnd of the long one.` },
    { key: 'arabic', headers: { Subject: word('مرحبا بالعالم: اجتماع يوم الخميس'), From: `${word('ليلى أحمد')} <layla@mock.test>` }, body: 'مرحبا، هذا نص عربي من اليمين إلى اليسار.' },
    { key: 'cjk', headers: { Subject: word('会議の議事録とお知らせ 日本語メール'), From: `${word('山田太郎')} <taro@mock.test>` }, body: 'こんにちは。これは日本語のメールです。' },
    { key: 'emoji', headers: { Subject: word('👨‍👩‍👧‍👦 Family 🇱🇹 trip 🎉🎉'), From: `${word('🦊 Fox')} <fox@mock.test>` }, body: 'Emoji only: 👩🏽‍🚀👍🏿' },
    { key: 'markup', headers: { Subject: '<img src=x onerror=alert(1)> & "quotes" </title>' }, body: '<script>alert(1)</script> is text here.' },
    { key: 'broken html', headers: { Subject: 'Edge: broken HTML' }, html: '<div><table><tr><td>Broken<b>bold<p>para</table></div></div></div><style>body{display:none}</style><p>Still readable.</p>' },
    { key: 'wide', headers: { Subject: 'Edge: very wide table' }, html: `<table width="2400" border="1"><tr>${'<td>wide cell</td>'.repeat(40)}</tr></table>` },
    { key: 'remote', headers: { Subject: 'Edge: remote images and a form', 'List-Unsubscribe': '<mailto:leave@mock.test?subject=unsubscribe>' }, html: '<p>Pictures below.</p><img src="https://images.mock.test/a.png" width="200" height="80"><a href="https://link.mock.test/page">A link</a><form action="https://form.mock.test"><input name="a"><button>Send</button></form>' },
    { key: 'attachments', headers: { Subject: 'Edge: awkward attachments' }, body: 'Three files.', parts: [
      { type: 'text/plain', name: '../../../escape.txt', content: 'path' },
      { type: 'application/octet-stream', name: `${'long-file-name-'.repeat(14)}.bin`, content: 'bin' },
      { type: 'text/plain', name: 'empty.txt', content: '' },
      { type: 'text/html', name: 'page.html', content: '<h1>Attached page</h1>' },
    ] },
    { key: 'invite', headers: { Subject: 'Edge: calendar invite' }, body: 'Please join.', parts: [
      { type: 'text/calendar', name: 'invite.ics', content: 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nMETHOD:REQUEST\r\nBEGIN:VEVENT\r\nUID:qa-1\r\nDTSTART:20270104T100000Z\r\nDTEND:20270104T110000Z\r\nSUMMARY:QA review\r\nORGANIZER:mailto:mon@mock.test\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n' },
    ] },
    { key: 'no date', headers: { Subject: 'Edge: no Date header', Date: null }, body: 'When was this?' },
    { key: 'code', headers: { Subject: 'Your sign-in code' }, body: 'Your verification code is 482913. It expires in 10 minutes.' },
  ];
  return specs.map(({ key: _key, empty, ...spec }, i) => {
    const date = new Date(now - (i + 1) * 47 * 60_000);
    const raw = rawMessage({ to, date, ...spec });
    return { uid: 1000 - i, flags: i % 3 ? [] : ['\\Seen'], internal_date: internalDate(date), modseq: 1000 - i, raw: empty ? raw.split('\n\n')[0].replace(/Content-Transfer.*/, '') + '\n\n' : raw };
  });
}

/** One conversation of `count` messages. */
export function hugeThread(to, count = 120, now = Date.now()) {
  const mid = (n) => `<huge-${n}@mock.test>`;
  return Array.from({ length: count }, (_, i) => {
    const date = new Date(now - 3 * 86_400_000 - (count - i) * 600_000);
    return {
      uid: 100 + i, flags: ['\\Seen'], internal_date: internalDate(date), modseq: 100 + i,
      raw: rawMessage({
        to, date, messageId: mid(i),
        headers: {
          From: i % 2 ? 'Bail Organa <bail@mock.test>' : 'Mon Mothma <mon@mock.test>',
          Subject: `${i ? 'Re: ' : ''}Huge thread check`,
          ...(i ? { 'In-Reply-To': mid(i - 1), References: mid(0) + ' ' + mid(i - 1) } : {}),
        },
        body: `Huge thread message ${i + 1} of ${count}.`,
      }),
    };
  });
}

function edgeScenario(owner) {
  const s = scenario({ owner, inbox: 0 });
  const inbox = s.state.mailboxes.find((m) => m.name === 'INBOX');
  inbox.messages = [...hugeThread(owner), ...edgeMessages(owner)].sort((a, b) => a.uid - b.uid);
  inbox.uid_next = 1001;
  inbox.highest_modseq = 1001;
  s.state.mailboxes.push(mailbox('Empty folder', 0, { owner }));
  return s;
}

/** Every mock IMAP account. The order fixes the port each one gets. */
export const QA_ACCOUNTS = [
  { id: id(1), email: 'luke@mock.test', name: 'Luke Skywalker', scenario: () => scenario({
    owner: 'luke@mock.test', subjectPrefix: 'Luke message', htmlQuoted: true,
    extraMailbox: { name: 'Sealed', count: 2, subjectPrefix: 'Sealed message', uidStart: 9301, pgpUid: 9303 },
    nestedMailboxes: ['Kunden', 'Kunden/Company XY', 'Kunden/Company XY/Project A', 'Kunden/Company XY/Project A/Invoices', 'Kunden/Company XY/Project B/Invoices'],
  }) },
  { id: id(2), email: 'vader@mock.test', name: 'Darth Vader', scenario: () => scenario({
    owner: 'vader@mock.test', subjectPrefix: 'Vader message', inbox: 700, crossFolderThread: false,
  }) },
  // The one account whose server misbehaves: message 907 is slow and then refused, 908 is
  // refused at once, 909 is gone from the server.
  { id: id(3), email: 'yoda@mock.test', name: 'Yoda', scenario: () => scenario({
    owner: 'yoda@mock.test', subjectPrefix: 'Yoda message', inbox: 9, inboxUidStart: 901, withAttachments: true, crossFolderThread: false,
    extraMailbox: { name: 'Bokelmu&Awg-hle', count: 3, subjectPrefix: 'Yoda umlaut', uidStart: 9101 },
    faults: [...unreadableBody(907, 3000), ...unreachableMessage(908), ...vanishedMessage(909)],
  }) },
  { id: id(5), email: 'edge@mock.test', name: 'Edge Cases', scenario: () => edgeScenario('edge@mock.test') },
  { id: id(6), email: 'empty@mock.test', name: 'Empty Mailbox', scenario: () => scenario({ owner: 'empty@mock.test', inbox: 0, archiveCount: 0 }) },
];

export const FAULT_MODES = ['pass', 'refuse', 'stall', 'delay'];

/**
 * A TCP proxy in front of one mock port, so a connection can be broken while the
 * app runs: `refuse` closes every connection, open ones too, `stall` keeps them
 * open and answers nothing, `delay` holds each server chunk `ms`, `pass` heals.
 * `drop()` cuts the open connections once and leaves new ones alone.
 */
export function startFaultProxy({ port = 0, target }) {
  let mode = 'pass';
  let ms = 0;
  const open = new Set();
  const wake = new Set();
  const drop = () => { for (const s of open) s.destroy(); };

  const server = net.createServer((client) => {
    if (mode === 'refuse') return client.destroy();
    const upstream = net.connect(target, '127.0.0.1');
    for (const [from, to] of [[client, upstream], [upstream, client]]) {
      open.add(from);
      from.on('error', () => {});
      // What is on its way, in order: a stall holds it, a delay holds what follows it too.
      const queue = [];
      let timer;
      const flush = () => {
        clearTimeout(timer);
        while (mode !== 'stall' && queue.length && queue[0].at <= Date.now()) {
          const { chunk } = queue.shift();
          if (to.writable) to.write(chunk);
        }
        if (mode === 'stall') from.pause();
        else {
          from.resume();
          if (queue.length) timer = setTimeout(flush, queue[0].at - Date.now());
        }
      };
      wake.add(flush);
      from.on('close', () => { open.delete(from); wake.delete(flush); clearTimeout(timer); to.destroy(); });
      from.on('data', (chunk) => {
        queue.push({ chunk, at: mode === 'delay' && from === upstream ? Date.now() + ms : 0 });
        flush();
      });
    }
    return undefined;
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve({
      port: server.address().port,
      drop,
      set(next, delayMs = 0) {
        if (!FAULT_MODES.includes(next)) throw new Error(`Unknown fault mode: ${next}`);
        mode = next;
        ms = delayMs;
        if (next === 'refuse') drop();
        for (const flush of wake) flush();
      },
      mode: () => mode,
      stop() { drop(); server.close(); },
    }));
  });
}
