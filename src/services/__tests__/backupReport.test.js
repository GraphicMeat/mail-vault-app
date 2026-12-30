// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

const send = vi.fn();
const save = vi.fn();
const writeTextFile = vi.fn();
vi.mock('../transport', () => ({ send: (...a) => send(...a) }));
vi.mock('@tauri-apps/api/app', () => ({ getVersion: async () => '9.9.9' }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ save: (...a) => save(...a) }));
vi.mock('@tauri-apps/plugin-fs', () => ({ writeTextFile: (...a) => writeTextFile(...a) }));

const { backupReportText, saveBackupReport } = await import('../backupReport');

const account = { id: 'acc', email: 'luke@mock.test' };
const unique = { emails: 1200, vault: 1200, copied: 1200, checked: 1190, entries: 1500, entries_vault: 1400, as_of: 1 };
const data = {
  unique, exact: true, external_available: true,
  folders: [{ path: 'INBOX', name: 'INBOX', server_count: 17, app_count: 220, app_have: 17, external_count: 242, external_have: 17, children: [] },
    { path: '[Gmail]', name: '[Gmail]', server_count: 0, app_count: 0, external_count: 0, children: [
      { path: '[Gmail]/Work', name: 'Work', server_count: 300, app_count: 200, app_have: 200, external_count: 200, external_have: 200, children: [] }] }],
};
const text = (over = {}, more = {}) => backupReportText({ account, data: { ...data, ...over }, folderPath: '/drive', at: 1, version: '9.9.9', ...more });

describe('the backup report', () => {
  it('says the archive is complete, and what it counted', () => {
    const report = text();
    expect(report).toContain('Archive complete: all 1,200 emails are in your backup folder');
    expect(report).toContain('luke@mock.test');
    expect(report).toContain('Size compared with the server: 1,190');
    expect(report).toContain('On the server 17, In your vault 17 +203, In your backup folder 17 +225');
    expect(report).toContain('Work: On the server 300, In your vault 200');
  });

  it.each([
    ['an email missing from the vault', { unique: { ...unique, vault: 1199, copied: 1199 } }, {}, 'Not complete: 1 email is not in your vault yet'],
    ['emails missing from the backup folder', { unique: { ...unique, copied: 1198 } }, {}, 'Not complete: 2 emails are not in your backup folder'],
    ['folders that were only counted', { unique: null, exact: false }, {}, 'cannot say whether every email is saved'],
    ['a drive that is not there', { unique: { ...unique, copied: null }, external_available: false }, {}, 'The backup folder could not be read'],
    ['copies paused without Premium', {}, { driveLocked: true }, 'No backup folder was compared'],
  ])('does not call it complete with %s', (_, over, more, says) => {
    const report = text(over, more);
    expect(report).toContain(says);
    expect(report).not.toContain('Archive complete');
  });

  it('calls an archive complete by its backup folder, and leaves this computer out', () => {
    const report = text({ archive: true, unique: { ...unique, vault: unique.emails, copied: unique.emails } });
    expect(report).toContain('Archive complete');
    expect(report).not.toMatch(/^.*In your vault/m);
  });

  it('says nothing of an archive whose drive is away', () => {
    const report = text({ archive: true, external_available: false, unique: { ...unique, vault: 0, copied: null } });
    expect(report).toContain('The backup folder could not be read');
    expect(report).not.toContain('Archive complete');
  });

  it('lists the emails the backup folder lacks', () => {
    const report = text({}, { missing: { count: 3, emails: [{ mailbox: 'INBOX', uid: 7, subject: 'Invoice', from: { address: 'shop@mock.test' }, date: null }] } });
    expect(report).toContain('shop@mock.test | Invoice | INBOX');
    expect(report).toContain('And 2 more');
  });
});

describe('saving it', () => {
  beforeEach(() => { vi.clearAllMocks(); send.mockResolvedValue({ count: 0, emails: [] }); });

  it('writes the text where the person says', async () => {
    save.mockResolvedValue('/home/luke/report.txt');
    expect(await saveBackupReport({ account, data, folderPath: '/drive' })).toBe(true);
    expect(writeTextFile).toHaveBeenCalledWith('/home/luke/report.txt', expect.stringContaining('MailVault 9.9.9'));
  });

  it('writes nothing when the dialog is closed', async () => {
    save.mockResolvedValue(null);
    expect(await saveBackupReport({ account, data })).toBe(false);
    expect(writeTextFile).not.toHaveBeenCalled();
  });
});
