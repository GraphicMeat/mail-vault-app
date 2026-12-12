import React from 'react';
import { Eye } from 'lucide-react';
import { useT } from '../../i18n/index.js';
import { useLifecycleStore, leaveLesson } from '../../stores/lifecycleStore';
import { TIPS, followingTip } from '../../data/tips.js';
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
 * The line that names tomorrow's tip, the next one in the registry whether it is approved or not:
 * a link that opens its preview in the reader (never delivers it). The last tip says it is the last.
 */
function Tomorrow({ tip }) {
  const t = useT();
  const following = followingTip(tip.n);
  if (!following) return <span data-testid="tip-last">{t('tips.lastTip')}</span>;
  return (
    <button type="button" data-testid="tip-tomorrow-link" onClick={() => lifecycle().peekTip(following.n)} className={`text-left ${LINK}`}>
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

const FOOTER = 'mt-8 pt-4 border-t border-mail-border flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-mail-text-muted';

/**
 * One daily tip in the reader (src/data/tips.js), in the lifecycle note's
 * frame: its art, the tip itself, and a footer that says what comes tomorrow
 * (a link to its preview) and offers the quiz (every setting at once, in the
 * reader; leaving a lesson for it asks as any way out does) or an end to the tips.
 */
export function TipMessageView({ row, tip, onOpenSettings }) {
  const t = useT();
  const footer = (
    <div data-testid="lifecycle-message-footer" className={FOOTER}>
      <Tomorrow tip={tip} />
      <button type="button" data-testid="tip-quiz" onClick={() => leaveLesson(() => lifecycle().openQuiz())} className={LINK}>{t('tips.quizLink')}</button>
      <button type="button" data-testid="tip-stop" onClick={() => lifecycle().stopTips()} className={LINK}>{t('tips.stop')}</button>
    </div>
  );
  return (
    <NoteChrome row={row} title={t(tip.titleKey)} meta={<Counter tip={tip} />} footer={footer}>
      <TipBody tip={tip} onOpenSettings={onOpenSettings} onDone={() => lifecycle().close()} lessonId={row.id} />
    </NoteChrome>
  );
}

/**
 * A tip as a read-only preview (lifecycleStore `peek`): drawn as it will arrive, under a line that
 * says it is a preview, its options inert. Nothing is delivered or marked read. Back returns to the
 * tip it was opened from; its own "Tomorrow" line opens the one after.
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
