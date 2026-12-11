import React, { useMemo } from 'react';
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
import { EmailRow, CompactEmailRow, PartyNames, listRowHeight } from '../EmailRow';
import { Private } from '../privacy/Private';
import { usePrivateAttr } from '../../hooks/usePrivacy';
import { Button } from '../ui/Button';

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

const NO_ACTIONS = {};
const noop = () => {};

/** The state's glyph on its tint, 16px: the header's and an example row's. */
function StateChip({ state }) {
  return (
    <span aria-hidden="true" className={`flex-none w-[22px] h-[22px] rounded-md grid place-items-center ${state.ground}`}>
      <state.Glyph size={16} strokeWidth={state.tone === 'only-copy' ? 2.6 : 2} className={state.ink} />
    </span>
  );
}

/**
 * The list's own mail, sorted by where each message lives: the rows the list
 * shows (`sortedEmails`, so never a message it holds out), read the way its
 * row reads custody (describeMessageState over withArchivedState; DESIGN.md,
 * The One Claim Rule), so gold only ever means a proven only copy (The Proof
 * Rule). The list is newest first: the first row of each tone is its newest,
 * the walk stops once all three are found, and the newest of all is row one.
 */
function useMailByState() {
  const sortedEmails = useMailStore((s) => s.sortedEmails);
  const archivedEmailIds = useMailStore((s) => s.archivedEmailIds);
  const serverKnown = useMailStore((s) => !!s.serverUids?.complete);
  return useMemo(() => {
    const state = useMailStore.getState();
    const rows = sortedEmails || [];
    const byTone = {};
    let found = 0;
    for (const email of rows) {
      if (!email) continue;
      const tone = describeMessageState(withArchivedState(email, state, archivedEmailIds), { serverKnown }).tone;
      if (byTone[tone]) continue;
      byTone[tone] = email;
      if (++found === STATES.length) break;
    }
    return { byTone, newest: rows.find(Boolean) ?? null };
  }, [sortedEmails, archivedEmailIds, serverKnown]);
}

/** A real message, drawn by the list's row: read-only, a click opens it. */
function RealRow({ email }) {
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
    <div data-testid="tip-state-row" data-example="false" className="bg-mail-surface" style={{ position: 'relative', height }}>
      <Row rowId={email.uid} email={email} isSelected={false} isChecked={false} onSelect={open} onToggleSelection={noop}
        style={{ height }} actions={NO_ACTIONS} preview
        unifiedInbox={unifiedInbox} accountColors={accountColors} isSaving={false} onStartSaving={noop} onStopSaving={noop}
        onRequestDelete={noop} onOpenMenu={noop} onCloseMenu={noop} />
    </div>
  );
}

/**
 * A state the mailbox has no message in, shown on an example: only the
 * sender, subject and date of `from` (the newest inbox message), never its
 * identity, so no row, selection or custody claim can reach that message.
 * Static and inert: no click, no tooltip, read out as an example.
 */
function ExampleRow({ state, from }) {
  const t = useT();
  const pa = usePrivateAttr();
  const sample = from
    ? { sender: partyDisplayName(getRowParties(from)[0]) || '', parties: getRowParties(from), subject: displayText(from.subject, '(No subject)'), date: from.date }
    : FICTIONAL[state.tone]();
  return (
    <div data-testid="tip-state-row" data-example="true" role="img" inert=""
      aria-label={t('tips.t1.exampleLabel', {
        // Masked in privacy mode as the list masks them; the made-up rows name no one.
        sender: from ? pa(sample.sender, 'name') : sample.sender,
        subject: pa(sample.subject, 'text'),
      })}
      className="flex gap-2.5 px-3 py-2.5 bg-mail-surface">
      <StateChip state={state} />
      <div className="flex-1 min-w-0 leading-snug">
        <div className="flex items-center gap-2">
          <span className="truncate min-w-0 text-[13px] font-semibold text-mail-text">
            {sample.parties ? <PartyNames parties={sample.parties} /> : sample.sender}
          </span>
          <span className="flex-none px-1.5 rounded-full border border-mail-border-strong text-[10.5px] font-semibold text-mail-text-muted">
            {t('tips.t1.example')}
          </span>
          <span className="ml-auto flex-none text-[11.5px] text-mail-text-muted">{formatEmailDate(sample.date)}</span>
        </div>
        <div className="truncate text-[12.5px] text-mail-text"><Private kind="text">{sample.subject}</Private></div>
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
  const { byTone, newest } = useMailByState();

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
        <T k="tips.t1.archive" parts={[(s) => <b>{s}</b>, (s) => <b>{s}</b>]} />
      </p>
      <div className="flex gap-2">
        <Button variant="primary" size="md" data-testid="tip-show-vault" onClick={showVault}>{t('tips.t1.showVault')}</Button>
        <Button variant="secondary" size="md" data-testid="tip-got-it" onClick={onDone}>{t('tips.t1.gotIt')}</Button>
      </div>
    </div>
  );
}
