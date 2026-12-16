// Which accounts' folders the drawer has folded and which folders are pinned, kept on this device
// between launches (localStorage, like the open sections in expanded.js; never fatal when it is
// missing). Desktop keeps the same two things in its settings store (`foldedAccounts`,
// `pinnedFolders`); the phone has no engine preference for them yet, so a desktop import does not
// carry them. The shapes and limits are desktop's (src/utils/folderModes.js normalizers).
import { readStorage, writeStorage } from '../store.js';
import { normalizeFoldedAccounts, normalizePinnedFolders } from '../../utils/folderModes.js';

const FOLDED_KEY = 'mv.mobile.drawerFolded';
const PINNED_KEY = 'mv.mobile.pinnedFolders';

function read(key, normalize) {
  try {
    return normalize(JSON.parse(readStorage(key) || '{}'));
  } catch {
    return {};
  }
}

function write(key, value) {
  writeStorage(key, Object.keys(value).length ? JSON.stringify(value) : null);
}

/** `{ [accountId]: true }` of the folded accounts. */
export const readFolded = () => read(FOLDED_KEY, normalizeFoldedAccounts);
export const writeFolded = (folded) => write(FOLDED_KEY, folded);

/** `{ [accountId]: string[] }` of the pinned folder paths. */
export const readPinned = () => read(PINNED_KEY, normalizePinnedFolders);
export const writePinned = (pinned) => write(PINNED_KEY, pinned);

/** `folded` with one account flipped. */
export function toggledFolded(folded, accountId) {
  const next = { ...folded };
  if (next[accountId]) delete next[accountId];
  else next[accountId] = true;
  return next;
}

/** `pinned` with one folder of one account pinned, or unpinned when it was. */
export function toggledPin(pinned, accountId, path) {
  const list = pinned[accountId] || [];
  const next = { ...pinned };
  const paths = list.includes(path) ? list.filter((p) => p !== path) : [...list, path];
  if (paths.length) next[accountId] = paths;
  else delete next[accountId];
  return next;
}

// Desktop's folded Views section (settingsStore `viewsSectionCollapsed`), kept on this device.
const VIEWS_FOLDED_KEY = 'mv.mobile.viewsFolded';

/** Whether the drawer's Views section is folded away. */
export function readViewsFolded() {
  try {
    return readStorage(VIEWS_FOLDED_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeViewsFolded(folded) {
  writeStorage(VIEWS_FOLDED_KEY, folded ? '1' : null);
}
