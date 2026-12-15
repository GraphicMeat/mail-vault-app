import React from 'react';
import { ChevronLeft, ChevronRight, Eye } from 'lucide-react';
import { useT } from '../../i18n/index.js';
import { useLifecycleStore, leaveLesson, tipThread } from '../../stores/lifecycleStore';
import { TIPS, followingTip, tipForRow } from '../../data/tips.js';
import { formatDateTime } from '../../utils/dateFormat';
import { NoteChrome } from '../NoteChrome';
import { ArchiveVaultTip } from './ArchiveVaultTip';
import { SettingTip } from './SettingTip';
import { ExplainerTip } from './LessonExplainer';
import { TipArt } from './TipArt';

const lifecycle = () => useLifecycleStore.getState();
const LINK = 'text-mail-accent-text hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-mail-accent rounded';

/**
 * A tip's own part, from its registry entry alone: its art and the tip itself
 * (tip 1's explainer, or a customization tip's options). Rendered by
 * TipMessageView, and by TipPeekView for a tip shown as a preview. A lesson without options
 * (`actions`, no `groups`) is the generic explainer (ExplainerTip). `onDone`:
 * tip 1's and an explainer's "Got it". `readOnly`: a preview, whose options change nothing. `lessonId`: the row of a
 * delivered tip open in the reader (SettingTip's tabs tell the leave question about it).
 */
export function TipBody({ tip, onOpenSettings, onDone, readOnly = false, lessonId = null }) {
  return (
    <>
      <TipArt art={tip.art} still={tip.still} />
      {tip.id === 'archive-vault' && <ArchiveVaultTip onDone={onDone} />}
      {tip.groups && <SettingTip tip={tip} onOpenSettings={onOpenSettings} readOnly={readOnly} lessonId={lessonId} />}
      {!tip.groups && tip.actions && <ExplainerTip tip={tip} onOpenSettings={onOpenSettings} onDone={onDone} readOnly={readOnly} />}
    </>
  );
}

/**
 * The line that names tomorrow's lesson, the next one in the registry: a link that delivers it now
 * into the lessons' thread, dated at the click, and opens it live in the reader (`pickTip`; leaving
 * this lesson asks as any way out does). The last lesson says it is the last.
 */
function Tomorrow({ tip }) {
  const t = useT();
  const following = followingTip(tip.n);
  if (!following) return <span data-testid="tip-last">{t('tips.lastTip')}</span>;
  return (
    <button type="button" data-testid="tip-tomorrow-link" onClick={() => leaveLesson(() => lifecycle().pickTip(following.n))} className={`text-left ${LINK}`}>
      <span data-testid="tip-tomorrow">{t('tips.tomorrow', { what: t(following.teaserKey || following.titleKey) })}</span>
    </button>
  );
}

function Counter({ tip }) {
  const t = useT();
  return (
    <>
      <span aria-hidden="true">·</span>
      <span data-testid="tip-counter">{t('tips.counter', { n: tip.n, total: TIPS.length })}</span>
    </>
  );
}

/**
 * The delivered lessons read as one thread: where this one sits in it, and Previous / Next to step
 * to its neighbours (leaving a lesson asks as any way out does). Nothing while there is one lesson.
 */
function ThreadNav({ row }) {
  const t = useT();
  const rows = useLifecycleStore((s) => s.rows);
  const thread = React.useMemo(() => tipThread(rows), [rows]);
  const at = thread.findIndex((r) => r.id === row.id);
  if (at < 0 || thread.length < 2) return null;
  const go = (to) => () => leaveLesson(() => lifecycle().open(thread[to].id));
  const BTN = 'p-0.5 rounded hover:bg-mail-border hover:text-mail-text disabled:opacity-40 disabled:hover:bg-transparent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-mail-accent';
  return (
    <>
      <span aria-hidden="true">·</span>
      <span className="inline-flex items-center gap-1" role="group" aria-label={t('tips.thread.label')}>
        <button type="button" data-testid="lesson-thread-previous" disabled={at === 0} onClick={go(at - 1)}
          aria-label={t('tips.thread.previous')} title={t('tips.thread.previous')} className={BTN}>
          <ChevronLeft size={14} aria-hidden="true" />
        </button>
        <span data-testid="lesson-thread-position" className="tabular-nums">{t('tips.thread.position', { n: at + 1, total: thread.length })}</span>
        <button type="button" data-testid="lesson-thread-next" disabled={at === thread.length - 1} onClick={go(at + 1)}
          aria-label={t('tips.thread.next')} title={t('tips.thread.next')} className={BTN}>
          <ChevronRight size={14} aria-hidden="true" />
        </button>
      </span>
    </>
  );
}

/**
 * The lessons' thread ("MailVault onboarding") over the open lesson, as a mail thread lists its
 * messages: every delivered lesson, oldest first, with when it came; bold while unread, the open
 * one marked. A click opens that lesson (leaving this one asks as any way out does). Nothing while
 * there is one lesson.
 */
function ThreadList({ row }) {
  const t = useT();
  const rows = useLifecycleStore((s) => s.rows);
  const thread = React.useMemo(() => tipThread(rows), [rows]);
  if (thread.length < 2) return null;
  return (
    <ol data-testid="lesson-thread-list" aria-label={t('tips.thread.subject')}
      className="m-0 mb-5 p-0 list-none rounded-lg border border-mail-border divide-y divide-mail-border text-[13px]">
      {thread.map((r) => {
        const current = r.id === row.id;
        return (
          <li key={r.id}>
            <button type="button" data-testid="lesson-thread-item" aria-current={current ? 'true' : undefined}
              onClick={() => { if (!current) leaveLesson(() => lifecycle().open(r.id)); }}
              className={`w-full flex items-center gap-3 px-3 py-1.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-mail-accent rounded-lg
                ${current ? 'bg-mail-accent-tint/40' : 'hover:bg-mail-surface-hover'}`}>
              <span dir="auto" className={`flex-1 min-w-0 truncate text-mail-text ${r.seen ? '' : 'font-semibold'}`}>{t(tipForRow(r).titleKey)}</span>
              <span className="flex-none whitespace-nowrap text-xs text-mail-text-muted tabular-nums">{formatDateTime(r.atMs)}</span>
            </button>
          </li>
        );
      })}
    </ol>
  );
}

const FOOTER = 'mt-8 pt-4 border-t border-mail-border flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-mail-text-muted';

/**
 * One daily tip in the reader (src/data/tips.js), in the lifecycle note's
 * frame: its art, the tip itself, and a footer that says what comes tomorrow
 * (a link that delivers it now) and offers the quiz (every setting at once, in the
 * reader; leaving a lesson for it asks as any way out does) or an end to the tips.
 */
export function TipMessageView({ row, tip, onOpenSettings }) {
  const t = useT();
  const footer = (
    <div data-testid="lifecycle-message-footer" className={FOOTER}>
      <Tomorrow tip={tip} />
      <button type="button" data-testid="tip-quiz" onClick={() => leaveLesson(() => lifecycle().openQuiz())} className={LINK}>{t('tips.quizLink')}</button>
      <button type="button" data-testid="tip-stop" onClick={() => lifecycle().askStop()} className={LINK}>{t('tips.stop')}</button>
    </div>
  );
  return (
    <NoteChrome row={row} title={t(tip.titleKey)} meta={<><Counter tip={tip} /><ThreadNav row={row} /></>} footer={footer}>
      <ThreadList row={row} />
      <TipBody tip={tip} onOpenSettings={onOpenSettings} onDone={() => lifecycle().close()} lessonId={row.id} />
    </NoteChrome>
  );
}

/**
 * A tip as a read-only preview (lifecycleStore `peek`): drawn as it will arrive, under a line that
 * says it is a preview, its options inert. Nothing is delivered or marked read. Back returns to the
 * tip it was opened from; its own "Tomorrow" line delivers the one after, as a lesson's does.
 */
export function TipPeekView({ tip, onOpenSettings }) {
  const t = useT();
  const from = useLifecycleStore((s) => s.openId);
  const row = { id: `tip:${tip.n}`, kind: 'tip', atMs: null };
  const footer = (
    <div data-testid="lifecycle-message-footer" className={FOOTER}>
      <Tomorrow tip={tip} />
    </div>
  );
  return (
    <NoteChrome row={row} title={t(tip.titleKey)} meta={<Counter tip={tip} />} footer={footer}>
      <div data-testid="tip-peek" className="mb-4 flex items-center gap-2 rounded-lg border border-mail-border bg-mail-surface px-3 py-2 text-xs text-mail-text-muted">
        <Eye size={14} aria-hidden="true" className="flex-none" />
        <span className="flex-1 min-w-0">{t('tips.peek.note')}</span>
        {from && (
          <button type="button" data-testid="tip-peek-back" onClick={() => lifecycle().closePeek()} className={`flex-none font-medium ${LINK}`}>
            {t('common.back')}
          </button>
        )}
      </div>
      <div data-testid="tip-peek-body" inert="">
        <TipBody tip={tip} onOpenSettings={onOpenSettings} readOnly onDone={() => {}} />
      </div>
    </NoteChrome>
  );
}
