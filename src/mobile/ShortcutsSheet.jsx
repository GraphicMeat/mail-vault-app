// Desktop's keyboard shortcuts list (components/ShortcutsModal.jsx) on the phone: `?` on a
// keyboard, or Settings > Help. The phone's actions only (shortcuts.js PHONE_SHORTCUTS).
import React from 'react';
import { DEFAULT_SHORTCUTS } from '../utils/defaultShortcuts.js';
import Sheet from './Sheet.jsx';
import { useT } from './i18n.js';
import { PHONE_SHORTCUTS } from './shortcuts.js';

const LABELS = {
  nextEmail: 'settings.shortcuts.nextEmail', prevEmail: 'settings.shortcuts.previousEmail',
  goToInbox: 'settings.shortcuts.goInbox', goToSent: 'settings.shortcuts.goSent', goToDrafts: 'settings.shortcuts.goDrafts',
  reply: 'chat.bubble.reply', replyAll: 'settings.shortcuts.replyAll', forward: 'settings.shortcuts.forward',
  toggleStar: 'settings.shortcuts.toggleStar', delete: 'common.delete', moveToFolder: 'rowMenu.moveFolder',
  snooze: 'snooze.action', compose: 'sidebar.compose', escape: 'settings.shortcuts.clearSelectionClose',
  focusSearch: 'search.search', showShortcuts: 'settings.shortcuts.showShortcuts', openSettings: 'settings.shortcuts.openSettings',
};

const GROUPS = [
  ['settings.shortcuts.navigation', ['nextEmail', 'prevEmail', 'goToInbox', 'goToSent', 'goToDrafts']],
  ['settings.shortcuts.actions', ['reply', 'replyAll', 'forward', 'toggleStar', 'delete', 'moveToFolder', 'snooze', 'compose']],
  [null, ['escape', 'focusSearch', 'showShortcuts', 'openSettings']],
];

const SYMBOLS = { Meta: '⌘', Alt: '⌥', Shift: '⇧', Escape: 'Esc' };

/** The key caps of a binding. */
export function keyCaps(binding) {
  if (!binding) return [];
  if (binding.includes('+') && binding.length > 1) return binding.split('+').map((p) => SYMBOLS[p] || p);
  if (binding.includes(' ')) return binding.split(' ');
  return [SYMBOLS[binding] || binding];
}

export default function ShortcutsSheet({ onClose }) {
  const t = useT();
  return (
    <Sheet kind="sheet" label={t('shortcuts.keyboardShortcuts')} onClose={onClose}>
      <div className="mv-sheet__grip" aria-hidden="true" />
      <h2 className="mv-sheet__title">{t('shortcuts.keyboardShortcuts')}</h2>
      <div className="mv-shortcuts">
        {GROUPS.map(([title, actions], i) => (
          <section key={title || i} className="mv-shortcuts__group">
            {title && <h3 className="mv-shortcuts__title">{t(title)}</h3>}
            {actions.filter((a) => PHONE_SHORTCUTS.includes(a)).map((a) => (
              <div key={a} className="mv-shortcuts__row">
                <span>{t(LABELS[a])}</span>
                <span className="mv-shortcuts__keys">
                  {keyCaps(DEFAULT_SHORTCUTS[a]).map((k, j) => <kbd key={j}>{k}</kbd>)}
                </span>
              </div>
            ))}
          </section>
        ))}
        <p className="mv-sheet__note">{t('shortcuts.press')} <kbd>?</kbd> {t('shortcuts.togglePanel')}</p>
      </div>
    </Sheet>
  );
}
