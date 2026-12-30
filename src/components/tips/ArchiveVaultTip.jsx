import React, { useMemo, useState } from 'react';
import { Cloud, CloudOff, HardDrive } from 'lucide-react';
import { useT, t as translate } from '../../i18n/index.js';
import { T } from '../../i18n/T.jsx';
import { useMailStore } from '../../stores/mailStore';
import { useLifecycleStore } from '../../stores/lifecycleStore';
import { useSettingsStore, normalizeListPreviewLines } from '../../stores/settingsStore';
import { showsFollowUps } from '../../stores/followUpStore';
import { openFolder } from '../../services/workflows/loadSubtree';
import { describeMessageState } from '../email/MessageStateIcon';
import { withArchivedState } from '../../utils/quickActionFacts';
import { getRowParties, partyDisplayName } from '../../utils/emailParser';
import { displayText } from '../../utils/bidiText';
import { formatEmailDate } from '../../utils/dateFormat';
import { EmailRow, CompactEmailRow, PartyNames, RowGutter, WithSnippet, listRowHeight } from '../EmailRow';
import { listRowGround } from '../../utils/listRowGround';
import { Private } from '../privacy/Private';
import { usePrivateAttr } from '../../hooks/usePrivacy';
import { Button } from '../ui/Button';
import { MailSourceSwitch } from '../sidebar/FolderSelector';
import { subjectText } from '../../i18n/subjectText';

// The three places a message can be, as describeMessageState names them
// (its `tone`), each on its own solid tint (DESIGN.md, The Solid Tint Rule).
const STATES = [
  { tone: 'server', key: 'server', Glyph: Cloud, ground: 'bg-mail-server-tint', ink: 'text-mail-server' },
  { tone: 'local', key: 'local', Glyph: HardDrive, ground: 'bg-mail-local-tint', ink: 'text-mail-local' },
  { tone: 'only-copy', key: 'onlyCopy', Glyph: CloudOff, ground: 'bg-mail-only-copy-tint', ink: 'text-mail-only-copy' },
];

// For a mailbox with no mail at all: made-up rows, never anyone's message.
const today = (h, m) => { const d = new Date(); d.setHours(h, m, 0, 0); return d.toISOString(); };
const FICTIONAL = {
  server: () => ({ sender: 'Northwind Bank', subject: translate('tips.t1.sample.server'), date: today(8, 15) }),
  local: () => ({ sender: 'Lena Ortiz', subject: translate('tips.t1.sample.local'), date: today(9, 42) }),
  'only-copy': () => ({ sender: 'Sam Patel', subject: translate('tips.t1.sample.onlyCopy'), date: new Date(Date.now() - 864e5).toISOString() }),
};
const BY_TONE = Object.fromEntries(STATES.map((state) => [state.tone, state]));

// The sample under the states: ten rows a filter, three of them only copies in All mail and Vault.
const SAMPLE_ROWS = 10;
const SAMPLE_GOLD = 3;
// The walk reads at most this many list rows, and keeps the first DONORS for Examples.
const WALK_CAP = 2000;
const DONORS = 30;
const SAMPLE_NOTES = { all: 'tips.t1.demo.note.all', server: 'tips.t1.demo.note.server', local: 'tips.t1.demo.note.local' };
// Ten made-up rows for a sample the mailbox cannot fill, each different, never anyone's message
// (the other tips' Examples draw on them too: MiniWorkspace).
export const SAMPLE_FICTION = [
  ['Northwind Bank', 'tips.t1.sample.server'], ['Lena Ortiz', 'tips.t1.sample.local'], ['Sam Patel', 'tips.t1.sample.onlyCopy'],
  ['Ravi Mehta', 'tips.t1.demo.sample.1'], ['Studio Nine', 'tips.t1.demo.sample.2'], ['Mara Lind', 'tips.t1.demo.sample.3'],
  ['Olu Ade', 'tips.t1.demo.sample.4'], ['Pia Novak', 'tips.t1.demo.sample.5'], ['Theo Grant', 'tips.t1.demo.sample.6'],
  ['Ana Cruz', 'tips.t1.demo.sample.7'],
];
const fiction = (i) => {
  const [sender, key] = SAMPLE_FICTION[i % SAMPLE_FICTION.length];
  return { sender, subject: translate(key), date: new Date(Date.now() - (i + 1) * 3 * 36e5).toISOString() };
};

const NO_ACTIONS = {};
// An Example has no body text: WithSnippet keeps the preview lines' layout and draws none.
const NO_SNIPPET = {};
const noop = () => {};

/** The state's glyph on its tint, 16px: each state block's header. */
function StateChip({ state }) {
  return (
    <span aria-hidden="true" className={`flex-none w-[22px] h-[22px] rounded-md grid place-items-center ${state.ground}`}>
      <state.Glyph size={16} strokeWidth={state.tone === 'only-copy' ? 2.6 : 2} className={state.ink} />
    </span>
  );
}

/** Two lists of walk entries, each in list order, as one list in list order. */
function merge(a, b) {
  const out = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) out.push(j >= b.length || (i < a.length && a[i].at < b[j].at) ? a[i++] : b[j++]);
  return out;
}

// What a row reads as: its sender and its subject, compared without case.
export const fold = (text) => (text || '').trim().toLowerCase();
export const senderOf = (email) => fold(partyDisplayName(getRowParties(email)[0]));
export const subjectOf = (email) => fold(displayText(email.subject, ''));
const messageKey = (email) => `${email._accountId}|${email._mailbox}|${email.uid}`;

/**
 * One filter of the sample: its real rows in list order, then Examples to make
 * ten. `gold` only copies are owed (All mail and Vault show three); any the
 * mailbox cannot prove are Examples, the rest of the shortfall Examples in
 * `fill`'s tones. An Example borrows the sender, subject and date of a list row
 * this view does not show yet (a donor), and is made up when none is left. No
 * message, and no made-up row, appears twice in one view: a donor is never a
 * shown message nor a copy of one, and a made-up row never shares a sender or a
 * subject with a row already there (a real mailbox can hold those very names).
 */
function sampleFilter(real, { gold = 0, fill, donors }) {
  const keys = new Set();
  const looks = new Set();
  const senders = new Set();
  const subjects = new Set();
  const see = (email) => {
    keys.add(messageKey(email));
    looks.add(`${senderOf(email)}\n${subjectOf(email)}`);
    senders.add(senderOf(email));
    subjects.add(subjectOf(email));
  };
  for (const entry of real) see(entry.email);
  let d = 0;
  const nextDonor = () => {
    while (d < donors.length) {
      const email = donors[d++].email;
      if (keys.has(messageKey(email)) || looks.has(`${senderOf(email)}\n${subjectOf(email)}`)) continue;
      see(email);
      return email;
    }
    return null;
  };
  let f = 0;
  let spare = 0;
  const nextFiction = () => {
    while (f < SAMPLE_FICTION.length) {
      const [sender, key] = SAMPLE_FICTION[f++];
      if (senders.has(fold(sender)) || subjects.has(fold(translate(key)))) continue;
      senders.add(fold(sender));
      subjects.add(fold(translate(key)));
      return f - 1;
    }
    // Only a mailbox holding nearly every made-up name gets here: repeat rather than show fewer rows.
    return spare++;
  };
  const owedGold = Math.max(0, gold - real.filter((entry) => entry.tone === 'only-copy').length);
  const examples = [];
  for (let i = 0; real.length + examples.length < SAMPLE_ROWS; i++) {
    const tone = i < owedGold ? 'only-copy' : fill[(i - owedGold) % fill.length];
    const from = nextDonor();
    examples.push(from ? { tone, from } : { tone, fiction: nextFiction() });
  }
  return { real, examples };
}

/**
 * The list's own mail, sorted by where each message lives: the rows the list
 * shows (`sortedEmails`, so never a message it holds out), read the way its
 * row reads custody (describeMessageState over withArchivedState; DESIGN.md,
 * The One Claim Rule), so gold only ever means a proven only copy (The Proof
 * Rule). One walk, newest first, feeds both the state blocks (the first row of
 * each tone) and the sample's three filters; it stops once every bucket is
 * full, and never reads past WALK_CAP rows, so a long list costs nothing more.
 */
function useTipMail() {
  const sortedEmails = useMailStore((s) => s.sortedEmails);
  const archivedEmailIds = useMailStore((s) => s.archivedEmailIds);
  const serverKnown = useMailStore((s) => !!s.serverUids?.complete);
  return useMemo(() => {
    const state = useMailStore.getState();
    const rows = sortedEmails || [];
    const server = [];
    const local = [];
    const gold = [];
    const plain = [];
    const donors = [];
    const plainRows = SAMPLE_ROWS - SAMPLE_GOLD;
    const limit = Math.min(rows.length, WALK_CAP);
    for (let at = 0; at < limit; at++) {
      const email = rows[at];
      if (!email) continue;
      const tone = describeMessageState(withArchivedState(email, state, archivedEmailIds), { serverKnown }).tone;
      const entry = { email, at, tone };
      if (donors.length < DONORS) donors.push(entry);
      if (tone === 'only-copy') {
        if (gold.length < SAMPLE_ROWS) gold.push(entry);
      } else {
        if (plain.length < plainRows) plain.push(entry);
        if (tone === 'server' && server.length < SAMPLE_ROWS) server.push(entry);
        if (tone === 'local' && local.length < plainRows) local.push(entry);
      }
      if (server.length >= SAMPLE_ROWS && local.length >= plainRows && plain.length >= plainRows && gold.length >= SAMPLE_GOLD) break;
    }
    // The ten newest: `plain` and `local` hold at most seven, so at least three only copies get in.
    const withGold = (others) => merge(others, gold).slice(0, SAMPLE_ROWS);
    return {
      byTone: { server: server[0]?.email, local: local[0]?.email, 'only-copy': gold[0]?.email },
      newest: donors[0]?.email ?? null,
      sample: {
        all: sampleFilter(withGold(plain), { gold: SAMPLE_GOLD, fill: ['server', 'local'], donors }),
        server: sampleFilter(server, { fill: ['server'], donors }),
        local: sampleFilter(withGold(local), { gold: SAMPLE_GOLD, fill: ['local'], donors }),
      },
    };
  }, [sortedEmails, archivedEmailIds, serverKnown]);
}

/** A real message, drawn by the list's row: read-only, a click opens it. */
function RealRow({ email, testId = 'tip-state-row' }) {
  const compact = useSettingsStore((s) => s.emailListStyle) === 'compact';
  const previewLines = useSettingsStore((s) => normalizeListPreviewLines(s.listPreviewLines));
  const density = useSettingsStore((s) => s.listDensity);
  const accountColors = useSettingsStore((s) => s.accountColors);
  const unifiedInbox = useMailStore((s) => s.unifiedInbox);
  const Row = compact ? CompactEmailRow : EmailRow;
  const open = (key, source, mailbox, message) => useMailStore.getState().selectEmail(key, source, mailbox, null, message);
  const height = listRowHeight(compact, previewLines, density);
  // The list's row is a virtual row (`.virtual-row`: absolute, top 0): this box is its anchor and keeps its height.
  return (
    <div data-testid={testId} data-example="false" className="bg-mail-surface" style={{ position: 'relative', height }}>
      <Row rowId={email.uid} email={email} isSelected={false} isChecked={false} onSelect={open} onToggleSelection={noop}
        style={{ height }} actions={NO_ACTIONS} preview
        unifiedInbox={unifiedInbox} accountColors={accountColors} isSaving={false} onStartSaving={noop} onStopSaving={noop}
        onRequestDelete={noop} onOpenMenu={noop} onCloseMenu={noop} />
    </div>
  );
}

/**
 * A state the mailbox has no message in, shown on an example: only the
 * sender, subject and date of `from` (a list row: the newest for a state
 * block, a donor for the sample), never its identity, so no row, selection or
 * custody claim can reach that message; `made` (or the state's FICTIONAL row)
 * when there is none. Static and inert: no click, no tooltip, read out as an
 * example.
 */
function ExampleRow({ state, from, made, testId = 'tip-state-row' }) {
  const t = useT();
  const pa = usePrivateAttr();
  const compact = useSettingsStore((s) => s.emailListStyle) === 'compact';
  const previewLines = useSettingsStore((s) => normalizeListPreviewLines(s.listPreviewLines));
  const density = useSettingsStore((s) => s.listDensity);
  const highlight = useSettingsStore((s) => s.emailRowHighlight);
  const sample = from
    ? { sender: partyDisplayName(getRowParties(from)[0]) || '', parties: getRowParties(from), subject: subjectText(from.subject), date: from.date }
    : made ?? FICTIONAL[state.tone]();
  const height = listRowHeight(compact, previewLines, density);
  const dense = density === 'compact';
  // The list row's own frame and classes (EmailRow / CompactEmailRow, a read
  // message), minus its pointer: same height, columns, type and chip slot. The
  // chip is the glyph alone, without the row's tooltip or custody reading.
  const ground = listRowGround({ highlight, selected: false, related: false, unread: false });
  const chip = (
    <span className="inline-flex items-center justify-center relative rounded">
      <span className="custody-chip" data-tone={state.tone}>
        <span className="custody-glyph"><state.Glyph size={compact ? 13 : 14} className={state.ink} /></span>
      </span>
    </span>
  );
  const gutter = <RowGutter stacked={compact || previewLines > 0} checked={false} onToggle={noop} state={chip} />;
  const sender = (
    <span data-testid="row-sender" dir="auto" className={compact ? 'truncate min-w-0 text-xs text-mail-text' : 'truncate min-w-0'}>
      {sample.parties ? <PartyNames parties={sample.parties} /> : sample.sender}
    </span>
  );
  const tag = (
    <span className="flex-none px-1.5 rounded-full border border-mail-border-strong text-[10.5px] leading-4 font-semibold text-mail-text-muted">
      {t('tips.t1.example')}
    </span>
  );
  const subject = <Private kind="text">{sample.subject}</Private>;
  const date = formatEmailDate(sample.date);
  return (
    <div data-testid={testId} data-example="true" data-tone={state.tone} role="img" inert=""
      aria-label={t('tips.t1.exampleLabel', {
        // Masked in privacy mode as the list masks them; the made-up rows name no one.
        sender: from ? pa(sample.sender, 'name') : sample.sender,
        subject: pa(sample.subject, 'text'),
      })}
      className="bg-mail-surface" style={{ position: 'relative', height }}>
      {compact ? (
        <div className={`virtual-row row-compact row-top${dense ? ' row-dense' : ''} group relative flex gap-2 px-4 border-b border-mail-border ${ground}`} style={{ height }}>
          {gutter}
          <div className={`flex-1 min-w-0 ${dense ? 'py-0.5' : 'py-1.5'}`}>
            <div className="flex items-center gap-1.5">
              {sender}{tag}
              <span className="text-xs text-mail-text-muted whitespace-nowrap ml-auto">{date}</span>
            </div>
            <div className="flex items-center gap-1.5">
              <span data-testid="row-subject" dir="auto" className="flex-1 min-w-0 truncate text-sm leading-snug text-mail-text">{subject}</span>
            </div>
          </div>
        </div>
      ) : (
        <div className={`virtual-row group relative flex ${previewLines > 0 ? 'row-top' : 'items-center'}${dense ? ' row-dense' : ''} gap-3 px-4 border-b border-mail-border ${ground}`} style={{ height }}>
          {gutter}
          <WithSnippet email={NO_SNIPPET}>
            <div className="w-[32%] max-w-48 min-w-[80px] flex-shrink flex items-center gap-1.5 text-mail-text">{sender}{tag}</div>
            <div className="flex-1 min-w-[120px] flex items-center gap-2">
              <span data-testid="row-subject" dir="auto" className="flex-1 min-w-0 truncate text-mail-text">{subject}</span>
              <span className="ml-auto text-xs text-mail-text-muted whitespace-nowrap flex-shrink-0">{date}</span>
            </div>
          </WithSnippet>
        </div>
      )}
    </div>
  );
}

/**
 * The All mail / Server / Vault switch on a sample Inbox: the list's own switch
 * and rows, but the pick is this sample's state only, never the list's mail
 * source (viewMode) or its rows. Each filter is ten rows (useTipMail).
 */
function SourceSample({ sample }) {
  const t = useT();
  const [source, setSource] = useState('all');
  const { real, examples } = sample[source];
  return (
    <div data-testid="tip-demo" data-source={source} className="mb-4 rounded-xl border border-mail-border overflow-hidden bg-mail-bg">
      <div className="flex items-center gap-2.5 px-3.5 py-2.5 border-b border-mail-border bg-mail-surface">
        <b className="text-[15px] text-mail-text">{t('sidebar.inbox')}</b>
        <span data-testid="tip-demo-count" className="text-xs text-mail-text-muted">{t('tips.t1.demo.count', { n: real.length + examples.length })}</span>
        <span className="ml-auto"><MailSourceSwitch value={source} onChange={setSource} /></span>
      </div>
      {real.map((entry) => <RealRow key={`r${entry.at}`} email={entry.email} testId="tip-demo-row" />)}
      {examples.map((example, i) => (
        <ExampleRow key={`e${i}`} testId="tip-demo-row" state={BY_TONE[example.tone]} from={example.from}
          made={example.from ? null : fiction(example.fiction)} />
      ))}
      <div data-testid="tip-demo-note" className="px-3.5 py-2 text-xs text-mail-text-muted border-t border-mail-border bg-mail-surface">
        {t(SAMPLE_NOTES[source])}
      </div>
    </div>
  );
}

/**
 * Tip 1: where mail lives, told with the user's own mail. Each state has one
 * real row from the mailbox, or an Example where it has none (a new user
 * rarely has an only copy).
 */
export function ArchiveVaultTip({ onDone }) {
  const t = useT();
  const { byTone, newest, sample } = useTipMail();

  const showVault = () => {
    const mail = useMailStore.getState();
    if (!showsFollowUps(mail) && mail.activeAccountId) void openFolder(mail.activeAccountId, 'INBOX');
    mail.setViewMode('local');
    useLifecycleStore.getState().close();
  };

  return (
    <div data-testid="tip-archive-vault" className="text-sm text-mail-text leading-relaxed">
      <p className="mb-3">{t('tips.t1.intro')}</p>
      {STATES.map((state) => (
        <section key={state.tone} data-testid="tip-state" data-state={state.tone}
          className="mb-2.5 rounded-xl border border-mail-border overflow-hidden">
          <div className={`flex items-center gap-2 px-3 py-2 text-[12.5px] text-mail-text-on-tint ${state.ground}`}>
            <StateChip state={state} />
            <b className="text-[13px] text-mail-text">{t(`tips.t1.${state.key}.title`)}</b>
            <span>{t(`tips.t1.${state.key}.body`)}</span>
          </div>
          {byTone[state.tone]
            ? <RealRow email={byTone[state.tone]} />
            : <ExampleRow state={state} from={newest} />}
        </section>
      ))}
      <p className="mt-3.5 mb-3">
        <T k="tips.t1.archive" parts={[(s) => <b>{s}</b>]} />
      </p>
      <p data-testid="tip-demo-intro" className="mb-3">
        <T k="tips.t1.demo.intro" parts={[(s) => <b>{s}</b>]} />
      </p>
      <SourceSample sample={sample} />
      <div className="flex gap-2">
        <Button variant="primary" size="md" data-testid="tip-show-vault" onClick={showVault}>{t('tips.t1.showVault')}</Button>
        <Button variant="secondary" size="md" data-testid="tip-got-it" onClick={onDone}>{t('tips.t1.gotIt')}</Button>
      </div>
    </div>
  );
}
