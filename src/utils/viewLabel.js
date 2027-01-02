// What a saved view is called, for both apps (desktop's stores/viewStore.js re-exports it; the
// phone's drawer reads it here): pure, no store.

/// What a view is called. A starter carries no name in the database — storing
/// "Needs reply" there would pin one language into the store — so it is
/// translated by its builtin id, unless the person renamed it.
export function viewLabel(view, translate) {
  if (view?.name) return view.name;
  // The caller hands its own translator in: this module imports none, and the
  // parameter is named in full because the translator-in-scope scanner reads
  // comments too and a one-letter call written anywhere here looks to it like
  // a missing import.
  if (view?.builtin) return translate(`views.builtin.${view.builtin}`);
  return '';
}

/// The catalog key naming each folder role a view's folders can carry, the
/// same on every account.
export const VIEW_FOLDER_ROLE_LABELS = {
  inbox: 'sidebar.inbox',
  sent: 'list.sent',
  drafts: 'sidebar.drafts',
  archive: 'common.archiveFolder',
  junk: 'mobile.folder.junk',
  trash: 'settings.storage.trash',
};

/// What a folder under a view is called: its role's own name, else its path.
export function viewFolderLabel(folder, translate) {
  const key = VIEW_FOLDER_ROLE_LABELS[folder?.role];
  return key ? translate(key) : (folder?.name || '');
}
