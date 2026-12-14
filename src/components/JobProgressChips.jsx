import React from 'react';
import { MboxUploadProgress } from './MboxUploadProgress';
import { FolderMoveProgress } from './FolderMoveProgress';
import { MailImportProgress } from './MailImportProgress';
import { FormatMigrationProgress } from './FormatMigrationProgress';

/**
 * The corner chips of the daemon's long jobs (MBOX upload, folder move,
 * Outlook / Thunderbird import, storage format migration). Each follows its
 * own job's events; none is a modal. `onOpenAccounts` is the upload chip's
 * sign-in link.
 */
export function JobProgressChips({ onOpenAccounts }) {
  return (
    <>
      <MboxUploadProgress onOpenAccounts={onOpenAccounts} />
      <FolderMoveProgress />
      <MailImportProgress />
      <FormatMigrationProgress />
    </>
  );
}
