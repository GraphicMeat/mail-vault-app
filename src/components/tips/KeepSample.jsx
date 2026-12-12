// Lesson 20's live sample (src/data/tips.js `sample: 'keep'`): bookmarks, played in the sample.
// The person's newest emails as the list's own rows, the open one in the reader with the reader's
// own buttons (EmailActionBar, the person's reader buttons, Bookmark message among them), and the dock
// of kept emails drawn by the real KeepDockView inside the sample window: one bubble per sender, a
// click on it opens its email in the sample reader again, its X takes it away. The kept list is the
// sample's own, under the shared rules (shared/keep.js); the real one (keepStore) is never touched.
// A preview (`readOnly`) keeps nothing.
import React, { useMemo, useState } from 'react';
import { useT } from '../../i18n/index.js';
import { useMailStore } from '../../stores/mailStore';
import { emailKey } from '../../stores/slices/unifiedHelpers';
import { useQuickActionConfiguration } from '../../hooks/useQuickActionConfiguration';
import { keepId, keptStacks, withToggled, withoutId, withoutSender } from '../../shared/keep';
import { EmailActionBar } from '../email/EmailActionBar';
import { KeepDockView } from '../keep/KeepDockView';
import { useExpandedStack } from '../keep/useExpandedStack';
import { MiniWindow, Reader, openOf } from './MiniWorkspace';
import { SampleRow, useOwnRowLook } from './sampleRows';
import { useOwnPreviewData } from './TipPreview';

// The emails the sample lists: enough for two senders and a second email of one of them.
const ROWS = 4;
// The open email under the list: its buttons, subject and a few lines, room for a bubble or two.
const READER_PX = 300;
// The lane at the window's edge the dock takes once something is kept.
const DOCK_PX = 232;
const SEEN = '\\Seen';
const noop = () => {};
// The reader's actions all get a handler, or the bar hides them; each only tells the sample's note.
const READER_HANDLERS = Object.fromEntries([
  'onReply', 'onReplyAll', 'onForward', 'onArchive', 'onDelete', 'onDeleteEverywhere', 'onMove',
  'onToggleRead', 'onToggleFlag', 'onSpam', 'onApplyLocalLabel', 'onReplyTemplate', 'onOpenInWindow',
  'onViewSource', 'onExport', 'onToggleEmailTheme', 'onKeep',
].map((name) => [name, noop]));
const STEPS = ['tips.t20.stepKeep', 'tips.t20.stepBubble', 'tips.t20.stepOpen', 'tips.t20.stepMore'];

/** What keeping an email puts in the kept list, as the reader's Keep does (useKeepToggle). */
function keptItemOf(email) {
  const from = Array.isArray(email.from) ? email.from[0] : email.from;
  return {
    accountId: email._accountId || email._srcAccountId || 'sample',
    mailbox: email._mailbox || 'INBOX',
    uid: email.uid,
    messageId: email.messageId ?? null,
    subject: email.subject || '',
    sender: { name: from?.name || '', address: from?.address || '' },
  };
}

/** The reader's buttons as the person has them, Bookmark message among them (the reader's default has it). */
function useReaderConfig() {
  const { config } = useQuickActionConfiguration('reader');
  return useMemo(() => (config.entries.some((entry) => entry.action === 'keep')
    ? config : { ...config, entries: [...config.entries, { id: 'keep', action: 'keep' }] }), [config]);
}

export function KeepSample({ readOnly = false }) {
  const t = useT();
  const sortedEmails = useMailStore((s) => s.sortedEmails);
  const data = useOwnPreviewData();
  const look = useOwnRowLook();
  const readerConfig = useReaderConfig();
  const emails = useMemo(() => {
    const own = (sortedEmails || []).filter(Boolean);
    return (own.length ? own : data.emails).slice(0, ROWS);
  }, [sortedEmails, data.emails]);
  const [openKey, setOpenKey] = useState(null);
  const [items, setItems] = useState([]);
  const [note, setNote] = useState(null);
  const live = useMemo(() => [...new Set(emails.map((email) => keptItemOf(email).accountId))], [emails]);
  const stacks = useMemo(() => keptStacks(items, live), [items, live]);
  const [expandedKey, setExpandedKey] = useExpandedStack(stacks);
  const open = emails.find((email) => emailKey(email) === openKey) || emails[0] || null;
  const openId = open ? keepId(keptItemOf(open)) : null;
  const kept = items.some((item) => keepId(item) === openId);

  const act = (entry) => {
    if (readOnly || !open) return;
    if (entry.action === 'keep') {
      setItems((now) => withToggled(now, keptItemOf(open), Date.now()));
      setNote(null);
    } else {
      setNote('tips.t20.onlyKeep');
    }
  };
  const pick = (email) => { if (!readOnly) setOpenKey(emailKey(email)); };
  const reopen = (item) => {
    const email = emails.find((row) => keepId(keptItemOf(row)) === keepId(item));
    if (email) setOpenKey(emailKey(email));
  };
  const reset = () => { setItems([]); setOpenKey(null); setNote(null); };

  const reader = open ? (height) => (
    <div data-testid="lesson-keep-reader" className="relative flex-1 min-w-0 flex" style={{ height }}>
      <Reader open={openOf(open)} height={height} lines={3}
        toolbar={(
          <div className="mb-1.5 -mx-1">
            <EmailActionBar email={open} variant="single" configOverride={readerConfig} preview onActionPreview={act}
              {...READER_HANDLERS} isKept={kept}
              isArchived={false} isRead={!!open.flags?.includes(SEEN)} isLocalOnly={false} isSentEmail={false} singleRecipient={false} />
          </div>
        )} />
      {/* The window's edge, where the app's dock sits: a lane of its own here, so no bubble covers the reader. */}
      {stacks.length > 0 && (
        <div className="relative flex-none border-l border-mail-border" style={{ width: DOCK_PX }}>
          <KeepDockView contained stacks={stacks} dock={{ side: 'right', top: 0 }} expandedKey={expandedKey} onExpand={setExpandedKey}
            onOpen={reopen} onRemove={(id) => setItems((now) => withoutId(now, id))}
            onCloseStack={(key) => setItems((now) => withoutSender(now, key, live))} onMove={noop} />
        </div>
      )}
    </div>
  ) : null;

  return (
    <div data-testid="lesson-keep" className="mb-3 rounded-xl border border-mail-border bg-mail-surface p-3.5" inert={readOnly ? '' : undefined}>
      <p className="mb-2 text-[13px] font-semibold">{t('tips.t20.sampleIntro')}</p>
      <ol className="m-0 mb-3 pl-5 list-decimal grid gap-0.5 text-[13px] text-mail-text-muted">
        {STEPS.map((key) => <li key={key}>{t(key)}</li>)}
      </ol>
      <MiniWindow data={data} layout="below" look={look} rowsPx={emails.length * look.height} count={emails.length}
        readerPx={READER_PX} live={!readOnly} reader={reader} noSidebar>
        {emails.map((email) => (
          <SampleRow key={emailKey(email)} email={email} look={look} selected={open === email} onPick={pick} />
        ))}
      </MiniWindow>
      <div className="flex items-center gap-3 mt-1.5 px-0.5 text-[12px] min-h-[20px]">
        <span data-testid="lesson-keep-note" role="status" className="text-mail-text-muted">{note ? t(note) : ''}</span>
        {items.length > 0 && (
          <button type="button" data-testid="lesson-keep-reset" onClick={reset}
            className="ml-auto inline-flex items-center gap-1 text-mail-accent-text hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-mail-accent rounded">
            {t('tips.t6.resetSample')}
          </button>
        )}
      </div>
    </div>
  );
}
