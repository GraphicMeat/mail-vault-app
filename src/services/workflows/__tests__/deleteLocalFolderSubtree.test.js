// Deleting a nested local folder (an Outlook or Thunderbird import tree)
// deletes every folder under it. The one open on screen can be one of those:
// it is gone too, so the view moves to INBOX instead of reloading a folder
// that no longer lists (a reload of a folder no longer local asks a server).
import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ deleteLocalFolder: vi.fn(), listLocalFolders: vi.fn() }));
vi.mock('../../api', () => api);
vi.mock('../../graphConfig', () => ({ isGraphAccount: () => false }));

const store = vi.hoisted(() => {
  let state = {};
  return {
    getState: () => state,
    setState: (fn) => { state = { ...state, ...(typeof fn === 'function' ? fn(state) : fn) }; },
    reset: (s) => { state = s; },
  };
});
vi.mock('../boundStore', () => ({ useMailStore: store }));

const { deleteLocalFolder, folderDelimiter } = await import('../folderOps');
const en = (await import('../../../i18n/locales/en.json')).default;

const ROOT = 'me 2026-12-14';
let activateAccount;
let loadEmails;
beforeEach(() => {
  activateAccount = vi.fn(() => Promise.resolve());
  loadEmails = vi.fn(() => Promise.resolve());
  api.deleteLocalFolder.mockResolvedValue({ deleted: 3 });
  api.listLocalFolders.mockResolvedValue([]);
  store.reset({ activeAccountId: 'acct', activeMailbox: `${ROOT}/Inbox/Sub`, localFolders: {}, activateAccount, loadEmails });
});

describe('deleting a local folder with folders under it', () => {
  it('moves the view to INBOX when the open folder was under it', async () => {
    await deleteLocalFolder('acct', ROOT);
    expect(api.deleteLocalFolder).toHaveBeenCalledWith('acct', ROOT);
    expect(activateAccount).toHaveBeenCalledWith('acct', 'INBOX');
  });

  it('a server listing that carries no delimiter does not take the local "/"', () => {
    expect(folderDelimiter([{ path: 'INBOX', delimiter: null }, { path: `${ROOT}/Inbox`, delimiter: '/', local: true }, { path: 'a.b', delimiter: '.' }])).toBe('.');
  });

  it('a delete refused while an import into the account runs says so in catalog words', async () => {
    api.deleteLocalFolder.mockRejectedValue(new Error('E_LOCAL_FOLDER_IMPORT_RUNNING: acct'));
    store.reset({ activeAccountId: 'acct', activeMailbox: 'INBOX', localFolders: {}, activateAccount, loadEmails });
    const refused = await deleteLocalFolder('acct', ROOT).then(() => null, (e) => e);
    expect(en['errors.E_LOCAL_FOLDER_IMPORT_RUNNING']).toBeTruthy();
    expect(refused?.message).toBe(en['errors.E_LOCAL_FOLDER_IMPORT_RUNNING']);
  });
});
