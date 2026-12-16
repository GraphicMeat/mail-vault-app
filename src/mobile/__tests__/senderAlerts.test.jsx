// @vitest-environment jsdom
// The viewer's sender safety alerts (SenderAlerts.jsx) fold: each shows its title line only, and a
// tap on it unfolds the explanation and the addresses (and folds them again), so a warning never
// takes the screen the message needs on a phone.
import { describe, it, expect, afterEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { t } from '../i18n.js';
import SenderAlerts from '../SenderAlerts.jsx';

afterEach(cleanup);

const body = { replyToMismatch: { fromDomain: 'graphicmeat.com', replyToAddress: 'leon@example.test' }, senderAlert: 'yellow' };
const row = { fromName: 'Bank', fromAddress: 'x@evil.test' };

describe('SenderAlerts', () => {
  it('each alert is one folded line; its title unfolds and folds the details', () => {
    render(<SenderAlerts body={body} row={row} />);
    const reply = screen.getByRole('button', { name: new RegExp(t('alert.replyTo.domainMismatch')) });
    const sender = screen.getByRole('button', { name: new RegExp(t('alert.sender.suspiciousSenderName')) });
    for (const b of [reply, sender]) expect(b.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('leon@example.test')).toBeNull();
    expect(screen.queryByText(t('alert.replyTo.repliesMessageWouldGoDifferent'))).toBeNull();
    fireEvent.click(reply);
    expect(reply.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('leon@example.test')).toBeTruthy();
    expect(screen.getByText(t('alert.replyTo.repliesMessageWouldGoDifferent'))).toBeTruthy();
    // The other alert stays folded.
    expect(sender.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(reply);
    expect(screen.queryByText('leon@example.test')).toBeNull();
  });
});
