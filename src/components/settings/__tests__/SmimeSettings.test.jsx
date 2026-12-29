// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const api = Object.fromEntries(['smimeList', 'smimeImportIdentity', 'smimeRemoveIdentity', 'smimeImportContact', 'smimeRemoveContact', 'smimeDistrustIssuer', 'smimeSetPrefs'].map(n => [n, vi.fn()]));
vi.mock('../../../services/smime', () => api);
const { SmimeSettings } = await import('../SmimeSettings');

const cert = (fingerprint, over) => ({ fingerprint, name: 'Bob', emails: ['bob@x.test'], issuer: 'Test CA', notBefore: 1, notAfter: 4_102_444_800, ...over });
const none = { identities: [], contacts: [] };
const pick = (id, name) => fireEvent.change(screen.getByTestId(id), { target: { files: [new File([new Uint8Array([1, 255])], name)] } });

beforeEach(() => { for (const fn of Object.values(api)) fn.mockReset().mockResolvedValue(none); });
afterEach(cleanup);

describe('SmimeSettings', () => {
  it('imports the chosen file with its password', async () => {
    api.smimeImportIdentity.mockResolvedValue({ identities: [cert('A')], contacts: [] });
    render(<SmimeSettings />);
    pick('smime-file-input', 'bob.p12');
    await screen.findByText('bob.p12');
    fireEvent.change(document.querySelector('input[type="password"]'), { target: { value: 'secret' } });
    fireEvent.click(screen.getByRole('button', { name: 'Import certificate' }));
    expect((await screen.findByTestId('smime-identity-row')).textContent).toContain('bob@x.test');
    expect(api.smimeImportIdentity).toHaveBeenCalledWith('Af8=', 'secret');
    expect(document.querySelector('input[type="password"]')).toBe(null);
  });

  it('says why a file was refused and keeps it chosen', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    api.smimeImportIdentity.mockRejectedValue(new Error('E_SMIME_PASSWORD: mac'));
    render(<SmimeSettings />);
    pick('smime-file-input', 'bob.p12');
    await screen.findByText('bob.p12');
    fireEvent.click(screen.getByRole('button', { name: 'Import certificate' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Could not update your certificates: The password does not open this file.');
    expect(screen.getByText('bob.p12')).toBeTruthy();
  });

  it('lists the issuers the user trusts, once there is one, and removes them', async () => {
    api.smimeList.mockResolvedValue({ ...none, issuers: [{ fingerprint: 'I', name: 'Example Corp CA', domain: 'example.test', notAfter: 4_102_444_800 }] });
    render(<SmimeSettings />);
    const row = await screen.findByTestId('smime-issuer-row');
    expect(row.textContent).toContain('Example Corp CA');
    expect(row.textContent).toContain('@example.test');
    fireEvent.click(screen.getByRole('button', { name: 'Stop trusting' }));
    await waitFor(() => expect(api.smimeDistrustIssuer).toHaveBeenCalledWith('I', 'example.test'));
    await waitFor(() => expect(screen.queryByText('Issuers you trust')).toBe(null));
  });

  it('adds and removes other people, and marks an expired certificate', async () => {
    api.smimeList.mockResolvedValue({ identities: [], contacts: [cert('C', { notAfter: 1000 })] });
    render(<SmimeSettings />);
    expect((await screen.findByTestId('smime-contact-row')).textContent).toContain('Expired');
    fireEvent.click(screen.getByRole('button', { name: 'Remove certificate' }));
    await waitFor(() => expect(api.smimeRemoveContact).toHaveBeenCalledWith('C'));
    pick('smime-contact-input', 'ann.cer');
    await waitFor(() => expect(api.smimeImportContact).toHaveBeenCalledWith('Af8='));
  });

  it('turns the two options on one at a time, and shows what the daemon kept', async () => {
    api.smimeList.mockResolvedValue({ ...none, prefs: { hideSubject: false, checkWithdrawn: true } });
    api.smimeSetPrefs.mockImplementation(async prefs => ({ ...none, prefs }));
    render(<SmimeSettings />);
    const toggle = name => screen.getByRole('switch', { name });
    await waitFor(() => expect(toggle('Check for withdrawn certificates').getAttribute('aria-checked')).toBe('true'));
    fireEvent.click(toggle('Hide the subject of encrypted mail'));
    await waitFor(() => expect(toggle('Hide the subject of encrypted mail').getAttribute('aria-checked')).toBe('true'));
    expect(api.smimeSetPrefs).toHaveBeenCalledWith({ hideSubject: true, checkWithdrawn: true });
  });
});
