// @vitest-environment jsdom
// Desktop's Report a bug or suggest a feature dialog (BugReportDialog.jsx) as a phone sheet, opened
// from Settings > Help: the same ladder (FAQ, Discussions, GitHub, email, idea), the email row
// opening compose to the developer with the system info, and its five minute cooldown.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import BugReport, { bugReportPrefill, BUG_COOLDOWN_KEY } from '../BugReport.jsx';
import Help from '../settings/Help.jsx';
import { t } from '../i18n.js';

vi.mock('../transport.js', () => ({
  daemonCall: vi.fn(async () => ({})),
  listen: vi.fn(() => () => {}),
}));

let opened;
beforeEach(() => {
  opened = [];
  globalThis.localStorage?.removeItem(BUG_COOLDOWN_KEY);
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function click() { opened.push(this.href); });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const row = (title) => screen.getByRole('button', { name: `${title.action}: ${t(title.key)}` });

describe('Bug report on the phone', () => {
  it('Help opens the sheet with desktop\'s description and five ways to report', () => {
    render(<Help onBugEmail={vi.fn()} version="1.2.3" />);
    fireEvent.click(screen.getByRole('button', { name: t('settings.help.reportBug2') }));
    const sheet = document.querySelector('[data-mv-bug-report]');
    expect(sheet).not.toBeNull();
    expect(sheet.textContent).toContain(t('bugReport.reportBugSuggestFeature'));
    expect(sheet.textContent).toContain(t('bugReport.description'));
    expect(sheet.querySelectorAll('[data-mv-bug-option]')).toHaveLength(5);
    expect(sheet.textContent).toContain(t('bugReport.githubThreadIsPublic'));
  });

  it('the GitHub row opens a new bug report discussion', () => {
    render(<BugReport version="1.2.3" onEmail={vi.fn()} onClose={vi.fn()} />);
    fireEvent.click(row({ action: t('common.open'), key: 'bugReport.reportGithub' }));
    expect(opened).toEqual(['https://github.com/GraphicMeat/mail-vault-app/discussions/new?category=bug-reports']);
  });

  it('email opens compose to the developer with the system info, then cools down', () => {
    const onEmail = vi.fn();
    const r = render(<BugReport version="1.2.3" accountCount={2} provider="google" onEmail={onEmail} onClose={vi.fn()} />);
    fireEvent.click(row({ action: t('sidebar.compose'), key: 'bugReport.emailDeveloper' }));
    expect(onEmail).toHaveBeenCalledTimes(1);
    const prefill = onEmail.mock.calls[0][0];
    expect(prefill.to).toBe('prime@graphicmeat.com');
    expect(prefill.subject).toBe('[Bug Report] MailVault v1.2.3');
    expect(prefill.text).toContain('App version: 1.2.3');
    expect(prefill.text).toContain('Accounts: 2');
    r.unmount();
    render(<BugReport version="1.2.3" onEmail={onEmail} onClose={vi.fn()} />);
    expect(row({ action: t('sidebar.compose'), key: 'bugReport.emailDeveloper' }).disabled).toBe(true);
    expect(document.querySelector('[data-mv-bug-report]').textContent).toContain(t('bugReport.availableAgainIn', { time: '5:00' }).slice(0, 8));
  });

  it('the prefill is plain text with the desktop\'s sections', () => {
    const p = bugReportPrefill({ version: '2.0.0', platform: 'iPhone', accountCount: 1, provider: 'password' });
    expect(p.text).toMatch(/System info \(auto-collected\)\nApp version: 2.0.0\nPlatform: iPhone\nAccounts: 1\nActive provider: password/);
    expect(p.text).toContain('What happened?');
    expect(p.text).toContain('Steps to reproduce\n1.\n2.\n3.');
    expect(p.text).toContain('What you expected instead');
  });
});
