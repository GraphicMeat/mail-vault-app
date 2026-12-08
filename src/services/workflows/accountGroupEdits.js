// Renaming or deleting an account group from Settings > Accounts > Groups while that group's inbox is
// open. The open group inbox is named by its group, so on its own the sidebar would only see a group
// that no longer exists and fall back to All Inboxes. Here the inbox follows on purpose: a rename
// keeps it open under the new name, a delete opens All Inboxes. The new identity is written before the
// groups change, so nothing in between ever sees the group inbox without its group.
import { useSettingsStore } from '../../stores/settingsStore';
import { useMailStore } from './boundStore';
import { normalizeGroupName } from '../accountGroups';

const sameGroup = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLocaleLowerCase() === b.toLocaleLowerCase();

function openGroupIs(name) {
  const { unifiedInbox, unifiedGroup } = useMailStore.getState();
  return !!unifiedInbox && sameGroup(unifiedGroup, normalizeGroupName(name));
}

/** Rename a group: 'ok', 'exists' (the new name is taken) or 'invalid', as the settings store answers. */
export function renameGroup(oldName, newName) {
  const open = openGroupIs(oldName);
  const settings = useSettingsStore.getState();
  const before = { unifiedGroup: useMailStore.getState().unifiedGroup };
  const next = normalizeGroupName(newName);
  if (open && next) useMailStore.setState({ unifiedGroup: next });
  const result = settings.renameAccountGroup(oldName, newName);
  if (!open || !next) return result;
  if (result !== 'ok') { useMailStore.setState(before); return result; }
  useMailStore.getState().setUnifiedInbox(true, next, true);
  return result;
}

/** Delete a group (its accounts become ungrouped); its open inbox gives way to All Inboxes. */
export function deleteGroup(name) {
  const open = openGroupIs(name);
  if (open) useMailStore.setState({ unifiedGroup: null });
  useSettingsStore.getState().deleteAccountGroup(name);
  if (open) useMailStore.getState().setUnifiedInbox(true, null, true);
}
