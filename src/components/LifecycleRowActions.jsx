import React, { useMemo, useState } from 'react';
import { useT } from '../i18n/index.js';
import { useQuickActionConfiguration } from '../hooks/useQuickActionConfiguration';
import { quickActionIcon } from '../utils/quickActionIcons';
import { quickActionTone } from '../utils/quickActionCatalog';
import { QuickActions } from './QuickActions';

const DELETES = ['delete', 'deleteServer', 'deleteEverywhere'];
const READS = ['toggleRead', 'markRead', 'markUnread'];

/**
 * The row actions the user set up for mail (Settings > Quick actions: inline, menu, wheel or a
 * favourite and a menu), narrowed to what a note from MailVault has: Mark as read (any read entry)
 * and Delete (any delete entry), each once, in the user's order and colours. A layout without one
 * of them gets it all the same; a favourite the note does not have falls to its first action.
 */
export function lifecycleRowConfig(config) {
  const entries = [];
  for (const entry of config?.entries || []) {
    if (DELETES.includes(entry.action) && !entries.some((e) => e.action === 'delete')) entries.push({ ...entry, action: 'delete' });
    else if (READS.includes(entry.action) && !entries.some((e) => e.action === 'markRead')) entries.push({ ...entry, action: 'markRead' });
  }
  if (!entries.some((e) => e.action === 'markRead')) entries.unshift({ id: 'lifecycle-read', action: 'markRead' });
  if (!entries.some((e) => e.action === 'delete')) entries.push({ id: 'lifecycle-delete', action: 'delete' });
  const favoriteId = entries.some((e) => e.id === config?.favoriteId) ? config.favoriteId : entries[0].id;
  return { ...config, entries, favoriteId };
}

/**
 * A lifecycle row's actions (the lessons' thread in the inbox list), where a mail row shows its
 * own: on the row a pointer or the keyboard is on, and while its menu is open. `unread`: Mark as
 * read is offered; `onRead` / `onDelete` do them. `display`: the compact row's icon-only buttons.
 */
export function LifecycleRowActions({ identity, unread, onRead, onDelete, display }) {
  const t = useT();
  const { config } = useQuickActionConfiguration('row');
  const [open, setOpen] = useState(false);
  const rowConfig = useMemo(() => lifecycleRowConfig(config), [config]);
  const descriptors = rowConfig.entries.map((entry) => ({
    id: entry.id,
    action: entry.action,
    label: t(entry.action === 'delete' ? 'common.delete' : 'rowMenu.markRead'),
    Icon: quickActionIcon(entry.action),
    hidden: entry.action === 'markRead' && !unread,
    disabled: false,
    tone: quickActionTone(entry.action),
    isDestructive: entry.action === 'delete',
    restoreFocus: true,
    onActivate: entry.action === 'delete' ? onDelete : onRead,
  }));
  return (
    <div data-testid="lifecycle-row-actions"
      className={`absolute right-2 top-1/2 -translate-y-1/2 flex items-center gap-1 ${open ? '' : 'invisible group-hover:visible group-focus-within:visible'} bg-mail-surface-hover rounded-md px-1`}>
      <QuickActions surface="row" config={rowConfig} descriptors={descriptors} identity={identity} onOpenChange={setOpen}
        {...(display ? { display } : {})} />
    </div>
  );
}
