// Desktop's keyboard shortcuts, action -> binding ("g i" is a sequence, "Meta+," a combo). An iPad
// keyboard uses them too.
export const DEFAULT_SHORTCUTS = {
  nextEmail: 'j',
  prevEmail: 'k',
  goToInbox: 'g i',
  goToSent: 'g s',
  goToDrafts: 'g d',
  reply: 'r',
  replyAll: 'a',
  forward: 'f',
  archive: 'e',
  toggleStar: 's',
  delete: '#',
  moveToFolder: 'm',
  snooze: 'b',
  compose: 'c',
  toggleSelect: 'x',
  selectAll: 'Meta+a',
  deselectAll: 'Meta+d',
  escape: 'Escape',
  focusSearch: '/',
  showShortcuts: '?',
  openSettings: 'Meta+,',
  undo: 'Meta+z',
  // Shift is implicit for a letter key: the hook's encoder only names it for named keys, so this is the capital.
  togglePrivacyMode: 'Meta+P',
};
