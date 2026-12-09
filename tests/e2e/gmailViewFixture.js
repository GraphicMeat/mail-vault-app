/**
 * A Gmail-shaped mock account (small X-GM-MSGIDs: a JS number carries them exactly) for connected-view-gmail-delete.test.js
 * (wdio.gmail.conf.js only).
 *
 * Gmail keeps one copy of a message per label folder, all under one
 * X-GM-MSGID: INBOX and [Gmail]/All Mail here. The mock's label model
 * (`ServerState::gmail`) does what Gmail does with them: a move into Trash
 * takes every label copy, an expunge in All Mail only archives.
 *
 * All Mail holds far more than the app pages off the server on open (the
 * 700 fillers are the newest), so its header cache stays partial: the three
 * targets are the OLDEST copies, uids 11 to 13 (INBOX: 1 to 3, so a row's
 * uid tells the two copies apart), and never get a cached row
 * unless something scrolls the whole folder.
 */

export const GMAIL_ACCOUNT_ID = '9a9a9a9a-9a9a-4a9a-8a9a-9a9a9a9a9a9a';
export const GMAIL_EMAIL = 'leia@mock.test';
export const GMAIL_ALL_MAIL = '[Gmail]/All Mail';
export const GMAIL_TRASH = '[Gmail]/Trash';
export const VIEW_TOKEN = 'Komunaliniai';

/** The targets: the same message in INBOX and All Mail, one X-GM-MSGID each. */
export const GMAIL_TARGETS = {
  // Finding 1: delete everywhere of the INBOX copy must take the All Mail twin out of the view too.
  twin: { subject: `${VIEW_TOKEN} twin`, inboxUid: 1, allMailUid: 11, gm: 1001 },
  // Finding 2: delete everywhere of the All Mail copy, whose row was never cached.
  // Archived on Gmail: All Mail only. An INBOX copy would be listed, and the
  // view would draw the message as that row (one row per Gmail message).
  allMail: { subject: `${VIEW_TOKEN} all mail`, inboxUid: null, allMailUid: 12, gm: 1002 },
  // Finding 3: the server copy goes to Trash behind the app's back; the vault INBOX copy stays.
  trashed: { subject: `${VIEW_TOKEN} trashed`, inboxUid: 3, allMailUid: 13, gm: 1003 },
};

const FILLERS = 700;
const INBOX_FILLERS = 5;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function stamp(minutes) {
  const d = new Date(Date.UTC(2026, 0, 1, 12, 0, 0) + minutes * 60_000);
  const pad = (n) => String(n).padStart(2, '0');
  const dow = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getUTCDay()];
  const mon = MONTHS[d.getUTCMonth()];
  const time = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:00`;
  return {
    internal: `${pad(d.getUTCDate())}-${mon}-${d.getUTCFullYear()} ${time} +0000`,
    header: `${dow}, ${pad(d.getUTCDate())} ${mon} ${d.getUTCFullYear()} ${time} +0000`,
  };
}

function raw({ subject, messageId, date }) {
  return [
    'From: Utility Desk <billing@utility.test>',
    `To: ${GMAIL_EMAIL}`,
    `Subject: ${subject}`,
    `Date: ${date}`,
    `Message-ID: <${messageId}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    '',
    `${subject} body.`,
    '',
  ].join('\n');
}

function box(name, attrs, messages) {
  const maxUid = messages.reduce((max, m) => Math.max(max, m.uid), 0);
  return { name, attrs, uid_validity: 1, uid_next: maxUid + 1, highest_modseq: maxUid + 1, messages };
}

function copy(uid, { subject, messageId, minutes, gm, flags = [] }) {
  const { internal, header } = stamp(minutes);
  return { uid, flags, internal_date: internal, modseq: uid, gm_msgid: gm, raw: raw({ subject, messageId, date: header }) };
}

/** The mock server's whole scenario (`mock_imap::Scenario` JSON). */
export function gmailScenario() {
  const inbox = [];
  const allMail = [];
  // The targets: oldest of all, so the newest-first page never reaches them.
  for (const [i, t] of Object.values(GMAIL_TARGETS).entries()) {
    const message = { subject: t.subject, messageId: `komunaliniai-${i + 1}@utility.test`, minutes: i, gm: t.gm };
    if (t.inboxUid != null) inbox.push(copy(t.inboxUid, message));
    allMail.push(copy(t.allMailUid, message));
  }
  // Archived mail: All Mail only, newer than the targets.
  for (let n = 1; n <= FILLERS; n++) {
    allMail.push(copy(20 + n, {
      subject: `Gmail filler ${n}`, messageId: `filler-${n}@mock.test`, minutes: 100 + n,
      gm: 100_000 + n, flags: ['\\Seen'],
    }));
  }
  // A few newest INBOX messages, in All Mail too.
  for (let n = 1; n <= INBOX_FILLERS; n++) {
    const message = { subject: `Gmail inbox ${n}`, messageId: `inbox-${n}@mock.test`, minutes: 10_000 + n,
      gm: 200_000 + n, flags: ['\\Seen'] };
    inbox.push(copy(3 + n, message));
    allMail.push(copy(20 + FILLERS + n, message));
  }
  return {
    state: {
      gmail: true,
      capabilities: ['IMAP4rev1', 'UIDPLUS', 'MOVE', 'CONDSTORE', 'IDLE', 'SPECIAL-USE', 'AUTH=XOAUTH2', 'X-GM-EXT-1'],
      mailboxes: [
        box('INBOX', ['\\HasNoChildren'], inbox),
        box('[Gmail]', ['\\Noselect', '\\HasChildren'], []),
        box(GMAIL_ALL_MAIL, ['\\HasNoChildren', '\\All'], allMail),
        box('[Gmail]/Sent Mail', ['\\HasNoChildren', '\\Sent'], []),
        box('[Gmail]/Drafts', ['\\HasNoChildren', '\\Drafts'], []),
        box(GMAIL_TRASH, ['\\HasNoChildren', '\\Trash'], []),
        box('[Gmail]/Spam', ['\\HasNoChildren', '\\Junk'], []),
      ],
    },
  };
}
