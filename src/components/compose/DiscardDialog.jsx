import React from 'react';
import { Dialog } from '../ui/Dialog';
import { Button } from '../ui/Button';
import { useT } from '../../i18n/index.js';

/**
 * Asked before a message with words in it, or any minimized one, is closed: keep it as a draft, throw it away, or stay.
 * `scheduled`: the window edits a scheduled email. That is no draft: kept as one, it could go out twice.
 * `empty`: nothing was written, so there is nothing to keep.
 */
export function DiscardDialog({ open, scheduled, empty, onCancel, onDiscard, onKeep }) {
  const t = useT();
  return (
    <Dialog
      open={open}
      onClose={onCancel}
      role="alertdialog"
      size="sm"
      panelBg="bg-mail-surface"
      className="visible" /* its window can be out of sight (ComposeModal `unseen`) */
      data-testid="compose-discard-dialog"
      title={t('compose.discardMessage')}
      description={scheduled ? t('compose.discardEditDescription') : empty ? undefined : t('compose.discardDescription')}
      footer={
        <div className="flex flex-wrap justify-end gap-2 w-full">
          <Button variant="ghost" onClick={onCancel} data-autofocus>{t('common.cancel')}</Button>
          <Button variant="danger" onClick={onDiscard}>{t('common.discard')}</Button>
          {!scheduled && !empty && <Button variant="primary" onClick={onKeep} data-testid="compose-keep-draft">{t('mobile.compose.saveDraft')}</Button>}
        </div>
      }
    />
  );
}
