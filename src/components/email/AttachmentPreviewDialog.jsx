import React, { useState, useEffect } from 'react';
import { Download, Save, ExternalLink, X } from 'lucide-react';
import { displayText } from '../../utils/bidiText';
import { Dialog } from '../ui/Dialog';
import { Button } from '../ui/Button';
import { getCleanBase64 } from '../../services/attachmentUtils';
import { useT } from '../../i18n/index.js';
import { usePrivateAttr } from '../../hooks/usePrivacy';
import { send } from '../../services/transport';
import { useSettingsStore } from '../../stores/settingsStore';
import { recognizeLines, textRecognitionAvailable } from '../../services/previewOcr';
import { AttachmentViewer, base64ToBytes } from './AttachmentViewer';

export { base64ToBytes };

export function mimeOf(attachment) {
  return (attachment.contentType || 'application/octet-stream').split(';')[0].trim();
}

/** Read one attachment's bytes (base64) from the message's cached .eml. */
export async function readAttachment({ accountId, mailbox, uid, attachmentIndex }) {
  const args = { accountId, mailbox, uid, attachmentIndex };
  // The .eml lands a beat after the light fetch answers; give it two more tries.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await send('maildir_read_attachment', args);
    } catch (err) {
      if (attempt < 2 && String(err).includes('not found')) {
        await new Promise(r => setTimeout(r, 500));
        continue;
      }
      throw err;
    }
  }
  throw new Error('Attachment content not available');
}

/**
 * The in-app preview, filling the window: AttachmentViewer (zoom, hand, text
 * layer) under a compact header with the file's name, the viewer's tools and
 * this file's actions. `loadContent` is the row's reader so the bytes are
 * fetched once and shared. In the app, "Open in default app" (`onOpen`, which
 * answers false when it failed) sits beside Download whether or not the file
 * was downloaded; compose passes no
 * actions (the file is about to be sent). Text recognition follows Settings >
 * Behavior > "Recognize text in previews" and runs in the daemon.
 */
export function AttachmentPreviewDialog({ attachment, kind, loadContent, onDownload, onSaveAs, onOpen, onClose }) {
  const t = useT();
  const pa = usePrivateAttr();
  const [content, setContent] = useState(null);
  const [error, setError] = useState(null);
  const recognizeText = useSettingsStore((s) => s.previewTextRecognition === true);
  const setRecognizeText = useSettingsStore((s) => s.setPreviewTextRecognition);

  // The row repaints on every download/flash state change and its parent hands
  // down a fresh attachment object per render. Neither may re-run the effect
  // below: a new read would reopen the document under the reader's eyes.
  useEffect(() => {
    let cancelled = false;
    setContent(null);
    setError(null);
    loadContent().then((b64) => {
      const bytes = getCleanBase64(b64);
      if (!bytes) throw new Error('Attachment has no content');
      if (!cancelled) setContent(bytes);
    }).catch((err) => {
      console.error('[Attachment] Preview failed:', err);
      if (!cancelled) setError(t('email.attachments.failedPreview'));
    });
    return () => { cancelled = true; };
  }, [kind, loadContent, t]);

  // "Open in default app" failing would otherwise show only on the row behind this dialog.
  const [openError, setOpenError] = useState(false);
  useEffect(() => {
    if (!openError) return undefined;
    const id = setTimeout(() => setOpenError(false), 4000);
    return () => clearTimeout(id);
  }, [openError]);
  const openInDefaultApp = async (e) => {
    setOpenError(false);
    try {
      if ((await onOpen(e)) === false) setOpenError(true);
    } catch (err) {
      console.error('[Attachment] Open in default app failed:', err);
      setOpenError(true);
    }
  };

  const isTauri = !!window.__TAURI__;
  // Off on a platform without OCR, whatever the setting says (it may come from another machine).
  const recognizing = recognizeText && textRecognitionAvailable();
  const name = displayText(pa(attachment.filename, 'filename'), t('email.attachments.unnamed'));
  const label = (text) => <span className="hidden md:inline">{text}</span>;
  const actions = (
    <>
      {openError && (
        <span className="text-xs text-mail-danger" role="alert" data-testid="attachment-preview-open-error">
          {t('email.attachments.viewer.openFailed')}
        </span>
      )}
      {isTauri && onOpen && (
        <Button variant="ghost" size="sm" onClick={openInDefaultApp} data-testid="attachment-preview-open"
          title={t('email.attachments.viewer.openDefault')} aria-label={t('email.attachments.viewer.openDefault')}>
          <ExternalLink size={14} />
          {label(t('email.attachments.viewer.openDefault'))}
        </Button>
      )}
      {onDownload && (
        <Button variant="ghost" size="sm" onClick={onDownload} data-testid="attachment-preview-download"
          title={t('email.attachments.download')} aria-label={t('email.attachments.download')}>
          <Download size={14} />
          {label(t('email.attachments.download'))}
        </Button>
      )}
      {isTauri && onSaveAs && (
        <Button variant="primary" size="sm" onClick={onSaveAs} title={t('email.attachments.save')} aria-label={t('email.attachments.save')}>
          <Save size={14} />
          {label(t('email.attachments.save'))}
        </Button>
      )}
      <Button variant="ghost" icon size="sm" onClick={onClose} aria-label={t('common.close')} title={t('common.close')}
        data-testid="attachment-preview-close">
        <X size={18} />
      </Button>
    </>
  );

  return (
    <Dialog
      open
      onClose={onClose}
      size="full"
      portal
      aria-label={name}
      className="attachment-preview-overlay"
      panelBorder="border-transparent"
      panelClassName="flex flex-col overflow-hidden"
      data-testid="attachment-preview-dialog"
    >
      <AttachmentViewer
        kind={kind}
        base64={content}
        mime={mimeOf(attachment)}
        alt={pa(attachment.filename, 'filename') || ''}
        error={error}
        title={name}
        actions={actions}
        recognizeText={recognizing}
        onRecognize={recognizeLines}
        recognizeAvailable={textRecognitionAvailable()}
        onToggleRecognizeText={setRecognizeText}
      />
    </Dialog>
  );
}
