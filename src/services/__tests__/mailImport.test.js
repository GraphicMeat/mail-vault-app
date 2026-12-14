// @vitest-environment jsdom
/**
 * The Outlook and Thunderbird import is a daemon job (src-daemon/src/
 * mail_import_job.rs). The app picks the source, maps the daemon's refusal
 * codes to catalog words (service errors are catalog keys) and listens to
 * `mail-import-progress`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const openMock = vi.fn();
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: (...a) => openMock(...a), save: vi.fn() }));
const sendMock = vi.fn(() => Promise.resolve(null));
vi.mock('../transport.js', () => ({ send: (...a) => sendMock(...a) }));
const listeners = {};
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (event, cb) => { (listeners[event] ||= []).push(cb); return () => {}; }),
}));

const mailImport = await import('../mailImport.js');
const en = (await import('../../i18n/locales/en.json')).default;

beforeEach(() => { openMock.mockReset(); sendMock.mockClear(); });

describe('the mail import service', () => {
  it('maps every daemon code to its catalog key, and anything else to a generic one', () => {
    const cases = [
      ['E_MAIL_IMPORT_UNKNOWN_FORMAT: /x/y.dat', 'errors.E_MAIL_IMPORT_UNKNOWN_FORMAT'],
      ['E_MAIL_IMPORT_UNREADABLE: /x: permission', 'errors.E_MAIL_IMPORT_UNREADABLE'],
      ['E_MAIL_IMPORT_LOCKED: Outlook.ost', 'errors.E_MAIL_IMPORT_LOCKED'],
      ['E_MAIL_IMPORT_ACCESS_DENIED: /Users/x', 'errors.E_MAIL_IMPORT_ACCESS_DENIED'],
      ['E_MAIL_IMPORT_RUNNING: job-1', 'errors.E_MAIL_IMPORT_RUNNING'],
      ['E_MAIL_IMPORT_NOT_FOUND: job-1', 'errors.E_MAIL_IMPORT_NOT_FOUND'],
      ['E_MAIL_IMPORT_NO_FOLDERS: acct1', 'errors.E_MAIL_IMPORT_NO_FOLDERS'],
      ['E_MAIL_IMPORT_FOLDER_FAILED: Failed to create the import folder', 'errors.E_MAIL_IMPORT_FOLDER_FAILED'],
      ['E_VAULT_UNAVAILABLE: closed', 'errors.E_VAULT_UNAVAILABLE'],
      ['errors.keychainBusy', 'errors.keychainBusy'],
      ['custody store unavailable: closed', 'mailImport.failed'],
    ];
    for (const [message, key] of cases) {
      expect(mailImport.errorKey(new Error(message)), message).toBe(key);
      // The daemon's own error text can arrive as a bare string.
      expect(mailImport.errorKey(message), message).toBe(key);
      expect(en[key], key).toBeTruthy();
    }
  });

  it('asks the daemon with the exact params of each route', async () => {
    sendMock.mockImplementation((cmd) => Promise.resolve(cmd === 'mail_import_status' ? { jobs: [{ jobId: 'j' }] } : { ok: cmd }));
    await mailImport.discover();
    await mailImport.scan('/a/b.pst');
    await mailImport.start({ sourcePath: '/a/b.pst', accountId: 'acct', mode: 'local', fallbackMailbox: 'INBOX' });
    expect(await mailImport.status()).toEqual([{ jobId: 'j' }]);
    await mailImport.cancel('job-1');
    expect(sendMock.mock.calls).toEqual([
      ['mail_import_discover', {}],
      ['mail_import_scan', { sourcePath: '/a/b.pst' }],
      ['mail_import_start', { sourcePath: '/a/b.pst', accountId: 'acct', mode: 'local', fallbackMailbox: 'INBOX' }],
      ['mail_import_status', {}],
      ['mail_import_cancel', { jobId: 'job-1' }],
    ]);
  });

  it('opens the file panel for Outlook files and the folder panel for a Thunderbird profile, where discovery found them', async () => {
    openMock.mockResolvedValueOnce('/Users/me/Documents/Outlook Files/me.pst');
    expect(await mailImport.pickOutlookFile('/Users/me/Documents/Outlook Files')).toBe('/Users/me/Documents/Outlook Files/me.pst');
    const [file] = openMock.mock.calls[0];
    expect(file.multiple).toBe(false);
    expect(file.directory).toBeFalsy();
    expect(file.defaultPath).toBe('/Users/me/Documents/Outlook Files');
    expect(file.filters).toEqual([{ name: en['mailImport.outlookFiles'], extensions: ['pst', 'ost', 'olm'] }]);

    openMock.mockResolvedValueOnce('/Users/me/Library/Thunderbird/Profiles/x.default');
    expect(await mailImport.pickThunderbirdFolder('/Users/me/Library/Thunderbird/Profiles')).toBe('/Users/me/Library/Thunderbird/Profiles/x.default');
    expect(openMock.mock.calls[1][0]).toMatchObject({ directory: true, multiple: false, defaultPath: '/Users/me/Library/Thunderbird/Profiles' });
  });

  it('hands progress payloads to the callback', async () => {
    const seen = [];
    await mailImport.onProgress((p) => seen.push(p));
    for (const cb of listeners['mail-import-progress'] || []) cb({ payload: { jobId: 'j', active: true } });
    expect(seen).toEqual([{ jobId: 'j', active: true }]);
  });
});
