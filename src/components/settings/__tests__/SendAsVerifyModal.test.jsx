// @vitest-environment jsdom
// The send-as check shows what the server decided in catalog words: never the
// server's reply or the TLS layer's text (CASA 4.1.4 / 6.2.1).
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

const mockSendEmail = vi.hoisted(() => vi.fn());
vi.mock('../../../services/api', () => ({ sendEmail: (...a) => mockSendEmail(...a) }));

import { SendAsVerifyModal } from '../SendAsVerifyModal';
import { t } from '../../../i18n/index.js';

const ACCOUNT = { id: 'a1', email: 'me@example.test', smtpHost: 'smtp.example.test' };

async function verify() {
  render(<SendAsVerifyModal isOpen account={ACCOUNT} sendAsAddress="alias@example.test" onClose={() => {}} />);
  fireEvent.click(screen.getByTestId('send-as-verify-send'));
  return (await screen.findByTestId('send-as-verify-result')).textContent;
}

beforeEach(() => {
  mockSendEmail.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('SendAsVerifyModal errors', () => {
  it('a send-as refusal reads as the catalog refusal', async () => {
    mockSendEmail.mockRejectedValue(new Error('smtp.example.test refused to send as alias@example.test (553 5.7.1 <alias@example.test>: Sender address rejected: not owned by user)'));
    const text = await verify();
    expect(text).toBe(t('settings.sendAs.refused', { sendAsAddress: 'alias@example.test' }));
    expect(text).not.toContain('553');
  });

  it('a TLS failure reads as the catalog certificate message, not the library text', async () => {
    mockSendEmail.mockRejectedValue(new Error('SMTP server smtp.example.test:465: TLS handshake failed: the server\'s certificate was not accepted'));
    const text = await verify();
    expect(text).toContain(t('errors.conn.serverSSecurityCertificateCould'));
    expect(text).not.toContain('smtp.example.test:465');
  });

  it('anything else reads as the generic connection message', async () => {
    mockSendEmail.mockRejectedValue('weird library state 0xdeadbeef');
    const text = await verify();
    expect(text).toBe(t('errors.conn.couldConnectMailServerCheck'));
  });
});
