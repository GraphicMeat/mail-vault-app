// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const api = Object.fromEntries(['smimeList', 'smimeImportIdentity', 'smimeRemoveIdentity', 'smimeImportContact', 'smimeRemoveContact'].map(n => [n, vi.fn()]));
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

  it('adds and removes other people, and marks an expired certificate', async () => {
    api.smimeList.mockResolvedValue({ identities: [], contacts: [cert('C', { notAfter: 1000 })] });
    render(<SmimeSettings />);
    expect((await screen.findByTestId('smime-contact-row')).textContent).toContain('Expired');
    fireEvent.click(screen.getByRole('button', { name: 'Remove certificate' }));
    await waitFor(() => expect(api.smimeRemoveContact).toHaveBeenCalledWith('C'));
    pick('smime-contact-input', 'ann.cer');
    await waitFor(() => expect(api.smimeImportContact).toHaveBeenCalledWith('Af8='));
  });
});
