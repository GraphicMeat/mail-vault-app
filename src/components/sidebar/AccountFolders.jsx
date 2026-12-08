import React, { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { FolderBubbles, FolderTree } from '../FolderTree';
import { useT } from '../../i18n/index.js';
import { buildMailboxTree, mailboxAncestors } from '../../services/workflows/mailboxTree';
import { foldedFolderPaths, visibleFolderPaths } from '../../utils/folderModes';

const NO_PINS = [];

/**
 * One account's folders as the folder mode and the fold decide. Pinned only and Smart draw the folders
 * their rule keeps and put the rest behind a "More folders" / "Quiet folders" row that opens them in
 * place (this component's state: it resets with the account or the mode). A folded account draws only
 * its pinned folders and the folder being read. The open folder always draws, and folder search
 * still looks through every folder, so no mode makes one unreachable.
 */
export function AccountFolders({
  accountId, mailboxes, mode = 'shared', folded = false, pinned = NO_PINS, activity, counts, activeMailbox,
  tagCloud = false, searchQuery = '', loading = false, ...treeProps
}) {
  const t = useT();
  const [showAll, setShowAll] = useState(false);
  useEffect(() => { setShowAll(false); }, [accountId, mode]);
  const searching = searchQuery.trim() !== '';
  const list = mailboxes || [];
  const filtering = (mode === 'pinned' || mode === 'smart') && !folded;

  const plan = useMemo(() => {
    if (folded) return { visible: foldedFolderPaths({ mailboxes: list, pinned, activePath: activeMailbox }), hidden: 0 };
    if (!filtering) return { visible: null, hidden: 0 };
    const { shown, hiddenCount } = visibleFolderPaths({
      mode, mailboxes: list.filter(box => !box.local), pinned, counts, activity, activePath: activeMailbox, now: Date.now(),
    });
    for (const box of list) if (box.local) shown.add(box.path);
    return { visible: shown, hidden: hiddenCount };
  }, [folded, filtering, mode, list, pinned, counts, activity, activeMailbox]);

  // Parents that hold a pinned or open folder open themselves, whatever the saved tree state is.
  const reveal = useMemo(() => {
    if (!plan.visible) return null;
    const tree = buildMailboxTree(list);
    const out = new Set();
    for (const path of [...pinned, activeMailbox]) for (const parent of mailboxAncestors(path, tree)) out.add(parent);
    return out;
  }, [plan.visible, list, pinned, activeMailbox]);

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
