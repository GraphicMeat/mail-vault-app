// @vitest-environment jsdom
// Outlook.com refuses IMAP until "Let devices and apps use IMAP" is on. The engine marks that
// failure (`imapDisabled`); the store keeps the mark and Add account shows the desktop's steps.
import { describe, it, expect, vi, afterEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import AddAccount from '../AddAccount.jsx';
import { useMobileStore } from '../store.js';
import { daemonCall } from '../transport.js';
import { t } from '../i18n.js';

vi.mock('../transport.js', () => ({
  daemonCall: vi.fn(),
  listen: vi.fn(() => () => {}),
  openAuthSheet: vi.fn(),
  closeAuthSheet: vi.fn(async () => {}),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const field = (key) => screen.getByLabelText(t(key));

async function failSignIn(result) {
  const onSubmit = vi.fn(async () => result);
  render(<AddAccount onSubmit={onSubmit} />);
  fireEvent.click(screen.getByRole('button', { name: t('mobile.add.imap') }));
  fireEvent.change(field('mobile.add.email'), { target: { value: 'ada@outlook.com' } });
  fireEvent.change(field('mobile.add.password'), { target: { value: 'pw' } });
  fireEvent.click(screen.getByRole('button', { name: t('common.next') }));
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: t('mobile.add.signIn') }));
  });
  return onSubmit;
}

describe('Outlook IMAP help', () => {
  it('shows the steps and both links when Outlook refused IMAP', async () => {
    await failSignIn({ ok: false, code: 'AUTH_FAILED', imapDisabled: true });
    const help = document.querySelector('[data-mv-outlook-help]');
    expect(help).not.toBeNull();
    expect(help.textContent).toContain(t('help.outlookImap.title'));
    expect(help.textContent).toContain(t('help.outlookImap.steps'));
    expect(screen.getByRole('img', { name: t('help.outlookImap.imageAlt') })).toBeTruthy();
    expect(screen.getByRole('button', { name: t('help.outlookImap.open') })).toBeTruthy();
    expect(screen.getByRole('button', { name: t('help.outlookImap.faq') })).toBeTruthy();
  });

  it('stays hidden for any other failure', async () => {
    await failSignIn({ ok: false, code: 'AUTH_FAILED' });
    expect(document.querySelector('[data-mv-outlook-help]')).toBeNull();
  });

  it('the store keeps the engine mark', async () => {
    daemonCall.mockResolvedValueOnce({ ok: false, code: 'AUTH_FAILED', imapDisabled: true });
    const result = await useMobileStore.getState().addAccount({
      email: 'ada@outlook.com', password: 'pw', imapHost: 'outlook.office365.com', imapPort: 993,
      security: 'ssl', smtpHost: 'smtp.office365.com', smtpPort: 587, smtpSecurity: 'starttls',
    });
    expect(result).toMatchObject({ ok: false, imapDisabled: true });
  });
});
