import React from 'react';
import { Sparkles, X } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { useLifecycleStore, leaveLesson } from '../stores/lifecycleStore';
import { formatDateTime } from '../utils/dateFormat';

/**
 * A note's frame, laid out like a mail (from, subject, date, then the text and
 * a footer) so it reads as a note from MailVault. `meta`: more of the from
 * line (a tip's number); `footer`: the line under the hairline. The date is when it came, date
 * and time as a mail's header shows it; a row with no `atMs` (a tip's preview, never delivered)
 * has no date.
 */
export function NoteChrome({ row, title, meta = null, footer, children }) {
  const t = useT();
  return (
    <div data-testid="lifecycle-message" data-kind={row.kind} className="flex-1 min-h-0 overflow-y-auto bg-mail-bg">
      <div className="max-w-2xl mx-auto px-6 py-6">
        <div className="flex items-start gap-3 mb-5">
          <div className="flex-shrink-0 w-9 h-9 rounded-full bg-mail-accent-tint text-mail-accent-text flex items-center justify-center">
            <Sparkles size={16} aria-hidden="true" />
          </div>
          <div className="flex-1 min-w-0">
            <h2 className="text-lg font-semibold text-mail-text leading-snug">{title}</h2>
            <div className="mt-0.5 flex items-center gap-2 text-xs text-mail-text-muted">
              <span data-testid="lifecycle-message-from" className="font-medium text-mail-text">{t('lifecycle.from')}</span>
              {meta}
              {row.atMs != null && (
                <span data-testid="lifecycle-message-date" className="ml-auto whitespace-nowrap">
                  {formatDateTime(row.atMs)}
                </span>
              )}
            </div>
          </div>
          <button type="button" data-testid="lifecycle-message-close"
            aria-label={t('common.close')} title={t('common.close')}
            onClick={() => leaveLesson(() => useLifecycleStore.getState().close())}
            className="flex-shrink-0 p-1 rounded text-mail-text-muted hover:text-mail-text hover:bg-mail-border">
            <X size={16} aria-hidden="true" />
          </button>
        </div>
        {children}
        {footer}
      </div>
    </div>
  );
}
