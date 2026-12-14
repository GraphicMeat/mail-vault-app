import React, { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { FolderBubbles, FolderTree } from '../FolderTree';
import { useT } from '../../i18n/index.js';
import { buildMailboxTree, mailboxAncestors } from '../../services/workflows/mailboxTree';
import { countFolders, foldedFolderPaths, pruneFolderTree, visibleFolderPaths } from '../../utils/folderModes';

const NO_PINS = [];

/**
 * One account's folders as the folder mode and the fold decide. Pinned only and Smart draw the folders
 * their rule keeps and put the rest behind a "More folders" / "Quiet folders" row that opens them in
 * place (this component's state: it resets with the account or the mode). A folded account draws only
 * its pinned folders and the folder being read. The open folder always draws, and folder search
 * still looks through every folder, so no mode makes one unreachable. `loading` says the list is on its
 * way; `onOpenInbox` says there is none saved yet and offers the account's Inbox instead.
 */
export function AccountFolders({
  accountId, mailboxes, mode = 'shared', folded = false, pinned = NO_PINS, activity, counts, activeMailbox,
  tagCloud = false, searchQuery = '', loading = false, onOpenInbox = null, ...treeProps
}) {
  const t = useT();
  const [showAll, setShowAll] = useState(false);
  useEffect(() => { setShowAll(false); }, [accountId, mode]);
  const searching = searchQuery.trim() !== '';
  const list = mailboxes || [];
  const filtering = (mode === 'pinned' || mode === 'smart') && !folded;

  // The folders a rule keeps, by their own path; the parents they are drawn under come from the
  // tree (pruneFolderTree), and so does the count of what the "More folders" row holds.
  const tree = useMemo(() => buildMailboxTree(list), [list]);
  const plan = useMemo(() => {
    if (folded) return { visible: foldedFolderPaths({ mailboxes: list, pinned, activePath: activeMailbox, parents: false }), hidden: 0 };
    if (!filtering) return { visible: null, hidden: 0 };
    const { shown } = visibleFolderPaths({
      mode, mailboxes: list.filter(box => !box.local), pinned, counts, activity, activePath: activeMailbox, now: Date.now(), parents: false,
    });
    const hidden = countFolders(tree) - countFolders(pruneFolderTree(tree, shown));
    for (const box of list) if (box.local) shown.add(box.path);
    return { visible: shown, hidden };
  }, [folded, filtering, mode, list, tree, pinned, counts, activity, activeMailbox]);

  // Parents that hold a pinned or open folder open themselves, whatever the saved tree state is.
  const reveal = useMemo(() => {
    if (!plan.visible) return null;
    const out = new Set();
    for (const path of [...pinned, activeMailbox]) for (const parent of mailboxAncestors(path, tree)) out.add(parent);
    // A nested local folder (an import tree) open: its parents too.
    for (const parent of mailboxAncestors(activeMailbox, buildMailboxTree(list, { local: true }))) out.add(parent);
    return out;
  }, [plan.visible, tree, list, pinned, activeMailbox]);

  // No saved list yet (an account never opened on this computer): its Inbox is one click away, and
  // opening it fetches the list.
  if (onOpenInbox && !list.length) return <button type="button" className="sidebar-folders-loading sidebar-folders-none"
    onClick={onOpenInbox}>{t('sidebar.noFoldersYet')}</button>;
  if (loading && !list.length) return <p role="status" className="sidebar-folders-loading">{t('sidebar.loadingFolders')}</p>;

  const Folders = tagCloud ? FolderBubbles : FolderTree;
  const open = showAll || searching;
  return <>
    <Folders accountId={accountId} mailboxes={list} activeMailbox={activeMailbox} counts={counts} pinned={pinnedSet(pinned)}
      visiblePaths={open ? null : plan.visible} reveal={open ? null : reveal} searchQuery={searchQuery} {...treeProps} />
    {filtering && !searching && plan.hidden > 0 && (
      <button type="button" className="sidebar-more-folders" aria-expanded={showAll} data-testid="more-folders"
        onClick={() => setShowAll(value => !value)}>
        {showAll ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
        <span>{showAll ? t('sidebar.fewerFolders')
          : t(mode === 'smart' ? 'sidebar.quietFolders' : 'sidebar.moreFolders', { count: plan.hidden })}</span>
      </button>
    )}
  </>;
}

// One Set per pins array, so the tree's pin context only changes when the pins do.
const sets = new WeakMap();
function pinnedSet(pinned) {
  if (!pinned.length) return null;
  if (!sets.has(pinned)) sets.set(pinned, new Set(pinned));
  return sets.get(pinned);
}
