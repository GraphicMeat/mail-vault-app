// @vitest-environment jsdom
// Settings > Privacy & security > Encryption: the OpenPGP keys the engine decrypts with, listed,
// imported (pasted, or a picked file whose handle goes straight to the engine) and removed.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { t } from '../i18n.js';

const engine = vi.hoisted(() => ({ calls: [], keys: [], picks: [] }));
const KEY = { fingerprint: 'ABCD1234EF567890ABCD1234EF567890ABCD1234', userIds: ['Bob <bob@x.test>'], created: 1_700_000_000 };

vi.mock('../transport.js', () => ({
  daemonCall: vi.fn(async (method, params = {}) => {
    engine.calls.push([method, params]);
    switch (method) {
      case 'mobile.pgp.listKeys':
        return { keys: engine.keys };
      case 'mobile.pgp.importKey':
        if (params.passphrase === 'wrong') throw Object.assign(new Error('E_PGP_PASSPHRASE: The passphrase does not unlock this key'), { code: 'INVALID' });
        if (params.passphrase === 'raw') throw Object.assign(new Error('rpgp: packet parser state 0x2a'), { code: 'INTERNAL' });
        engine.keys = [KEY];
        return { keys: engine.keys };
      case 'mobile.pgp.removeKey':
        engine.keys = engine.keys.filter((k) => k.fingerprint !== params.fingerprint);
        return { keys: engine.keys };
      default:
        throw Object.assign(new Error(method), { code: 'UNSUPPORTED' });
    }
  }),
  pickFiles: vi.fn(async () => engine.picks),
  listen: vi.fn(() => () => {}),
}));

// Desktop's Encryption view over the engine (settings/Privacy.jsx).
const { Encryption: EncryptionSettings } = await import('../settings/Privacy.jsx');

beforeEach(() => { engine.calls = []; engine.keys = []; engine.picks = []; });
afterEach(cleanup);

const imports = () => engine.calls.filter(([m]) => m === 'mobile.pgp.importKey').map(([, p]) => p);

describe('Settings > Encryption', () => {
  it('imports a pasted key with its passphrase, lists it, and clears the fields', async () => {
    render(<EncryptionSettings />);
    await waitFor(() => expect(screen.queryByTestId('pgp-no-keys')).toBeTruthy());
    expect(screen.getByText(t('pgp.decryptOnly'))).toBeTruthy();
    const importBtn = screen.getByRole('button', { name: t('pgp.import') });
    expect(importBtn.disabled).toBe(true);

    const pass = screen.getByLabelText(t('pgp.passphraseLabel'));
    const key = screen.getByLabelText(t('pgp.keyLabel'));
    fireEvent.change(pass, { target: { value: 'pw' } });
    fireEvent.change(key, { target: { value: '-----BEGIN PGP PRIVATE KEY BLOCK-----' } });
    fireEvent.click(importBtn);

    await waitFor(() => expect(screen.queryByTestId('pgp-key-row')).toBeTruthy());
    expect(imports()).toEqual([{ armored: '-----BEGIN PGP PRIVATE KEY BLOCK-----', passphrase: 'pw' }]);
    expect(screen.getByText('Bob <bob@x.test>')).toBeTruthy();
    expect(screen.getByText('ABCD 1234 EF56 7890 ABCD 1234 EF56 7890 ABCD 1234')).toBeTruthy();
    expect(key.value).toBe('');
    expect(pass.value).toBe('');
  });

  it('shows the engine\'s reason when the passphrase is wrong, and keeps the fields', async () => {
    render(<EncryptionSettings />);
    await waitFor(() => expect(screen.queryByTestId('pgp-no-keys')).toBeTruthy());
    fireEvent.change(screen.getByLabelText(t('pgp.passphraseLabel')), { target: { value: 'wrong' } });
    fireEvent.change(screen.getByLabelText(t('pgp.keyLabel')), { target: { value: 'key' } });
    fireEvent.click(screen.getByRole('button', { name: t('pgp.import') }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe(t('pgp.failed', { err: t('errors.pgpPassphrase') }));
    expect(screen.getByLabelText(t('pgp.keyLabel')).value).toBe('key');
  });

  it('shows the generic catalog message for an error with no OpenPGP code', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<EncryptionSettings />);
    await waitFor(() => expect(screen.queryByTestId('pgp-no-keys')).toBeTruthy());
    fireEvent.change(screen.getByLabelText(t('pgp.passphraseLabel')), { target: { value: 'raw' } });
    fireEvent.change(screen.getByLabelText(t('pgp.keyLabel')), { target: { value: 'key' } });
    fireEvent.click(screen.getByRole('button', { name: t('pgp.import') }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe(t('pgp.failed', { err: t('errors.pgpGeneric') }));
    expect(alert.textContent).not.toContain('rpgp');
    quiet.mockRestore();
  });

  it('hands a picked key file to the engine by its handle only', async () => {
    engine.picks = [{ handle: 'out/ab/key.asc', name: 'key.asc', size: 900, mime: 'application/pgp-keys' }];
    render(<EncryptionSettings />);
    await waitFor(() => expect(screen.queryByTestId('pgp-no-keys')).toBeTruthy());
    fireEvent.change(screen.getByLabelText(t('pgp.passphraseLabel')), { target: { value: 'pw' } });
    fireEvent.click(screen.getByRole('button', { name: t('pgp.chooseFile') }));
    await waitFor(() => expect(screen.queryByTestId('pgp-key-row')).toBeTruthy());
    expect(imports()).toEqual([{ handle: 'out/ab/key.asc', passphrase: 'pw' }]);
  });

  it('every picked file goes to the engine, so no copy is left behind', async () => {
    engine.picks = [{ handle: 'out/ab/a.asc', name: 'a.asc' }, { name: 'b.asc', error: 'UNREADABLE' }, { handle: 'out/cd/c.asc', name: 'c.asc' }];
    render(<EncryptionSettings />);
    await waitFor(() => expect(screen.queryByTestId('pgp-no-keys')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: t('pgp.chooseFile') }));
    await waitFor(() => expect(imports()).toHaveLength(2));
    expect(imports()).toEqual([{ handle: 'out/ab/a.asc', passphrase: '' }, { handle: 'out/cd/c.asc', passphrase: '' }]);
  });

  it('a cancelled pick imports nothing', async () => {
    render(<EncryptionSettings />);
    await waitFor(() => expect(screen.queryByTestId('pgp-no-keys')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: t('pgp.chooseFile') }));
    await new Promise((r) => setTimeout(r, 20));
    expect(imports()).toEqual([]);
  });

  it('removes a key', async () => {
    engine.keys = [KEY];
    render(<EncryptionSettings />);
    const remove = await screen.findByRole('button', { name: t('pgp.removeKey') });
    fireEvent.click(remove);
    await waitFor(() => expect(screen.queryByTestId('pgp-no-keys')).toBeTruthy());
    expect(engine.calls.at(-1)).toEqual(['mobile.pgp.removeKey', { fingerprint: KEY.fingerprint }]);
  });
});
