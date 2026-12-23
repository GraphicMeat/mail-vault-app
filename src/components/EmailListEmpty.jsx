import React from 'react';
import { Cloud, HardDrive, Layers, Mail, Search, ServerOff } from 'lucide-react';
import { useMailStore } from '../stores/mailStore';
import { useT } from '../i18n/index.js';

/** The message list with no row to draw: says why, and offers the way out. */
export function EmailListEmpty({ unreadOnly, toggleUnreadOnly, searchActive, onClearSearch, viewMode, loadedCount }) {
  const t = useT();
  // Same signal the sidebar's ConnectionErrorCard reads, so the empty
  // state and the account row can never disagree about reachability.
  const connectionStatus = useMailStore(s => s.connectionStatus);
  // Phone only (preview/workspace.js): mail of this folder older than the phone keeps.
  const olderOnServer = useMailStore(s => s.olderOnServer);
  return (
    <div
      data-testid="email-list-empty-state"
      className="flex flex-col items-center justify-center h-full p-6 text-center text-mail-text-muted"
    >
      {unreadOnly && !searchActive ? (
        <>
          <Mail size={48} className="mb-4 opacity-50" />
          <p>{t('list.noUnreadMessages')}</p>
          <p className="text-sm mt-2">
            {loadedCount > 0
              ? t('list.loadedAllRead', { count: loadedCount })
              : t('list.folderEmpty')}
          </p>
          <button
            onClick={toggleUnreadOnly}
            className="mt-4 px-4 py-2 bg-mail-surface border border-mail-border rounded-lg
                      text-sm hover:border-mail-accent transition-colors"
          >
            {t('list.showAllMessages')}
          </button>
        </>
      ) : searchActive ? (
        <>
          <Search size={48} className="mb-4 opacity-50" />
          <p>{t('list.noResultsFound')}</p>
          <p className="text-sm mt-2">{t('list.tryDifferentKeywordsAdjustFilters')}</p>
          <button
            onClick={onClearSearch}
            className="mt-4 px-4 py-2 bg-mail-surface border border-mail-border rounded-lg
                      text-sm hover:border-mail-accent transition-colors"
          >
            {t('list.clearSearch')}
          </button>
        </>
      ) : viewMode === 'local' ? (
        <>
          <HardDrive size={48} className="mb-4 opacity-50" />
          <p>{t('list.nothingVaultFolder')}</p>
          <p className="text-sm mt-2">{t('list.switchServerThenArchiveWhat')}</p>
        </>
      ) : viewMode === 'server' ? (
        <>
          {/* This used to read "This folder is empty or server is
              unreachable" — one line for two states the app can already
              tell apart, so neither answer was usable. connectionStatus
              is the same signal the sidebar's error card reads. */}
          {connectionStatus === 'error' ? (
            <>
              <ServerOff size={48} className="mb-4 opacity-50" />
              <p>{t('list.cantReachServer')}</p>
              <p className="text-sm mt-2">{t('list.folderMayNotEmptyNothing')}</p>
            </>
          ) : (
            <>
              <Cloud size={48} className="mb-4 opacity-50" />
              <p>{t('list.nothingServerFolder')}</p>
              <p className="text-sm mt-2">{t('list.anythingAlreadyArchivedStillVault')}</p>
            </>
          )}
        </>
      ) : olderOnServer ? (
        <>
          <Layers size={48} className="mb-4 opacity-50" />
          <p>{t('mobile.list.older')}</p>
          <button
            onClick={() => useMailStore.getState().requestSettingsTab('storage')}
            className="mt-4 px-4 py-2 bg-mail-surface border border-mail-border rounded-lg
                      text-sm hover:border-mail-accent transition-colors"
          >
            {t('mobile.list.keepMore')}
          </button>
        </>
      ) : (
        <>
          <Layers size={48} className="mb-4 opacity-50" />
          <p>{t('list.noEmailsFolder')}</p>
        </>
      )}
    </div>
  );
}
