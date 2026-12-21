import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { useAccountStore } from '../stores/accountStore';
import { useSelectionStore } from '../stores/selectionStore';
import { savedMailboxes } from '../utils/quickActionFacts';
import { Search, Loader2 } from 'lucide-react';
import { FolderIcon } from './FolderTree';
import { motion } from 'framer-motion';
import { mailboxLabel, decodeImapUtf7 } from '../utils/imapUtf7';
import { buildMailboxTree } from '../services/workflows/mailboxTree';
import { useViewportShift } from '../hooks/useViewportShift';
import { registerPopoverLayer } from '../hooks/useDialogA11y';
import { t as tr, useT  } from '../i18n/index.js';

/**
 * Every folder you could file into, in the order the server files them, each
 * carrying the trail of names above it.
 *
 * The old version read `mb.children`, which is always empty — so every row came
 * back at depth 0 and ten folders called "erledigt" were ten identical buttons.
 */
export function selectableFolders(mailboxes) {
  const out = [];
  const walk = (nodes, trail) => {
    for (const node of nodes) {
      const here = [...trail, mailboxLabel(node.name)];
      // An unselectable container is not a target, but its children are.
      if (!node.noselect) out.push({ ...node, trail: here });
      walk(node.children, here);
    }
  };
  walk(buildMailboxTree(mailboxes), []);
  return out;
}

export function MoveToFolderDropdown({ uids, onClose, anchorRect, accountId, currentMailbox, onMove, returnFocusRef }) {
  const t = useT();
  const targetMailboxes = useAccountStore(s => savedMailboxes(s, accountId || s.activeAccountId));
  const activeAccountId = useAccountStore(s => s.activeAccountId);
  const activeMailbox = useAccountStore(s => s.activeMailbox);
  const moveEmails = useSelectionStore(s => s.moveEmails);

  const [filter, setFilter] = useState('');
  const [moving, setMoving] = useState(false);
  const [error, setError] = useState(null);
  const inputRef = useRef(null);
  const dropdownRef = useRef(null);
  const closePicker = useCallback(() => {
    onClose?.();
    requestAnimationFrame(() => returnFocusRef?.current?.focus?.());
  }, [onClose, returnFocusRef]);

  // A view or a search can open mail of an account whose folders nothing has read yet.
  const unread = !targetMailboxes?.length && (accountId || activeAccountId);
  const [asking, setAsking] = useState(!!unread);
  useEffect(() => {
    if (!unread) return;
    setAsking(true);
    import('../services/workflows/accountMailboxes').then(m => m.loadAccountMailboxes(unread, { ask: true }))
      .catch(() => {}).finally(() => setAsking(false));
  }, [unread]);

  // Inside the window wherever it opened: beside a menu item on the bottom
  // row, above the selection bar, under a toolbar button.
  useViewportShift(dropdownRef, true, [anchorRect?.top, anchorRect?.left]);

  // Auto-focus search input
  useEffect(() => {
    // Small delay so the dropdown renders first
    const t = setTimeout(() => inputRef.current?.focus(), 50);
    return () => clearTimeout(t);
  }, []);

  // Close on click outside
  useEffect(() => {
    const handleClickOutside = (e) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target)) {
        closePicker();
      }
    };
    // Delay listener to avoid immediate close from the click that opened the dropdown
    const t = setTimeout(() => document.addEventListener('mousedown', handleClickOutside), 0);
    return () => {
      clearTimeout(t);
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [closePicker]);

  // Own Escape/Tab while open so a host dialog does not close or trap focus
  // before the folder picker gets to dismiss itself.
  useEffect(() => registerPopoverLayer(closePicker, { handlesTab: true }), [closePicker]);

  // The host dialog yields Tab to this portal. Let normal Tab movement work
  // inside the picker, and wrap at either end so focus stays in the layer.
  useEffect(() => {
    const handleKeyDown = (e) => {
      if (e.key !== 'Tab') return;
      const panel = dropdownRef.current;
      if (!panel) return;
      e.stopImmediatePropagation();
      const focusable = [...panel.querySelectorAll('input:not([disabled]), button:not([disabled]), [tabindex]:not([tabindex="-1"])')];
      if (!focusable.length) { e.preventDefault(); return; }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!panel.contains(document.activeElement)) {
        e.preventDefault();
        first.focus();
      } else if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', handleKeyDown, true);
    return () => document.removeEventListener('keydown', handleKeyDown, true);
  }, []);

  const excludedMailbox = currentMailbox || (accountId === activeAccountId ? activeMailbox : null);
  const folders = useMemo(() => {
    // Filter out the current mailbox
    const filtered = selectableFolders(targetMailboxes).filter(mb => mb.path !== excludedMailbox);
    if (!filter.trim()) return filtered;
    const q = filter.toLowerCase();
    return filtered.filter(mb => mailboxLabel(mb.name).toLowerCase().includes(q)
      || decodeImapUtf7(mb.path).toLowerCase().includes(q)
      || mb.path.toLowerCase().includes(q));
  }, [targetMailboxes, excludedMailbox, filter]);

  // A search takes the parents away, and indentation with nothing to indent
  // from says nothing — so the row names its own parent instead.
  const searching = filter.trim().length > 0;

  const handleMove = async (targetPath) => {
    if (moving) return;
    setMoving(true);
    setError(null);
    try {
      await (onMove ? onMove(targetPath) : moveEmails(uids, targetPath));
      closePicker();
    } catch (err) {
      console.error('Move failed:', err);
      setError(err.message || 'Failed to move emails');
      setMoving(false);
    }
  };

  // Position the dropdown below the anchor
  const style = {};
  if (anchorRect) {
    style.position = 'fixed';
    style.top = anchorRect.bottom + 4;
    style.left = anchorRect.left;
    style.zIndex = 9999;
  }

  const content = (
    <motion.div
      ref={dropdownRef}
      // Scale, like every other popover: a slide would put the measured box
      // 8px off its resting place at the moment the viewport sum runs.
      initial={{ opacity: 0, scale: 0.95 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: 0.95 }}
      transition={{ duration: 0.15 }}
      data-testid="move-to-folder-dropdown"
      className="bg-mail-bg border border-mail-border rounded-xl overflow-hidden w-64"
      style={style}
      onClick={event => event.stopPropagation()}
    >
      {/* Search input */}
      <div className="p-2 border-b border-mail-border">
        <div className="flex items-center gap-2 px-2 py-1.5 bg-mail-surface rounded-lg">
          <Search size={14} className="text-mail-text-muted flex-shrink-0" />
          <input
            ref={inputRef}
            type="text"
            data-testid="move-folder-search"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder={t('moveTo.searchFolders')}
            aria-label={t('moveTo.searchFolders')}
            className="bg-transparent text-sm text-mail-text placeholder:text-mail-text-muted outline-none w-full"
          />
        </div>
      </div>

      {/* Folder list */}
      <div className="max-h-64 overflow-y-auto py-1">
        {folders.length === 0 ? (
          <div className="px-4 py-3 text-sm text-mail-text-muted text-center">
            {t(unread && asking ? 'folderMove.loadingFolders' : 'moveTo.noFoldersFound')}
          </div>
        ) : (
          folders.map((folder) => (
            <button
              key={folder.path}
              data-testid="move-folder-option"
              data-path={folder.path}
              onClick={() => handleMove(folder.path)}
              disabled={moving}
              title={folder.trail.join(' \u203a ')}
              className="w-full flex items-center gap-2 px-3 py-1.5 text-sm text-mail-text
                        hover:bg-mail-surface-hover transition-colors disabled:opacity-50 text-left"
              style={{ paddingLeft: `${12 + (searching ? 0 : folder.depth * 16)}px` }}
            >
              <FolderIcon node={folder} accountId={accountId || activeAccountId} size={14} className="flex-shrink-0" aria-hidden="true" />
              <span className="truncate">
                {searching ? folder.trail.slice(-2).join(' \u203a ') : mailboxLabel(folder.name)}
              </span>
            </button>
          ))
        )}
      </div>

      {/* Moving indicator */}
      {moving && (
        <div className="flex items-center gap-2 px-3 py-2 border-t border-mail-border text-sm text-mail-text-muted">
          <Loader2 size={14} className="animate-spin" />
          {t('moveTo.moving')}
        </div>
      )}

      {/* Error */}
      {error && (
        <div className="px-3 py-2 border-t border-mail-border text-xs text-mail-danger">
          {error}
        </div>
      )}
    </motion.div>
  );
  return anchorRect ? createPortal(content, document.body) : content;
}
