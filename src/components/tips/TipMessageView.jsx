import React from 'react';
import { useT } from '../../i18n/index.js';
import { useLifecycleStore } from '../../stores/lifecycleStore';
import { TIPS, nextTip } from '../../data/tips.js';
import { NoteChrome } from '../NoteChrome';
import { ArchiveVaultTip } from './ArchiveVaultTip';
import { SettingTip } from './SettingTip';
import { TipArt } from './TipArt';

/**
 * One daily tip in the reader (src/data/tips.js), in the lifecycle note's
 * frame: its art, the tip itself, and a footer that says what comes tomorrow
 * and offers the quiz (every setting at once) or an end to the tips.
 */
export function TipMessageView({ row, tip, onOpenSettings }) {
  const t = useT();
  const next = nextTip(tip.n);
  const meta = (
    <>
      <span aria-hidden="true">·</span>
      <span data-testid="tip-counter">{t('tips.counter', { n: tip.n, total: TIPS.length })}</span>
    </>
  );
  const footer = (
    <div data-testid="lifecycle-message-footer"
      className="mt-8 pt-4 border-t border-mail-border flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-mail-text-muted">
      {next && <span data-testid="tip-tomorrow">{t('tips.tomorrow', { what: t(next.teaserKey || next.titleKey) })}</span>}
      <button type="button" data-testid="tip-quiz" onClick={() => useLifecycleStore.getState().openQuiz()}
        className="text-mail-accent-text hover:underline">{t('tips.quizLink')}</button>
      <button type="button" data-testid="tip-stop" onClick={() => useLifecycleStore.getState().stopTips()}
        className="text-mail-accent-text hover:underline">{t('tips.stop')}</button>
    </div>
  );
  return (
    <NoteChrome row={row} title={t(tip.titleKey)} meta={meta} footer={footer}>
      <TipArt art={tip.art} still={tip.still} />
      {tip.id === 'archive-vault' && <ArchiveVaultTip onDone={() => useLifecycleStore.getState().close()} />}
      {tip.setting && <SettingTip tip={tip} onOpenSettings={onOpenSettings} />}
    </NoteChrome>
  );
}
