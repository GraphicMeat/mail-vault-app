// @vitest-environment jsdom
// Desktop's mail arrival celebration on the phone (MailArrival.jsx): after the tour and after a new
// account, envelopes fly into the drawer; Continue or the X closes it.
import { describe, it, expect, vi, afterEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

const { default: MailArrival } = await import('../MailArrival.jsx');
const { t } = await import('../i18n.js');

afterEach(cleanup);

describe('MailArrival', () => {
  it('says where the mail lands and closes on Continue', () => {
    const onClose = vi.fn();
    render(<MailArrival kind="onboarding" onClose={onClose} />);
    expect(screen.getByRole('dialog', { name: t('celebration.heading') })).toBeTruthy();
    expect(document.querySelectorAll('.mail-arrival-envelope').length).toBe(12);
    fireEvent.click(screen.getByRole('button', { name: t('celebration.continue') }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('a new account lands in the vault picture, and the X closes it', () => {
    const onClose = vi.fn();
    render(<MailArrival kind="account" onClose={onClose} />);
    expect(document.querySelector('.mail-arrival-drawer-account')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: t('common.close') }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
