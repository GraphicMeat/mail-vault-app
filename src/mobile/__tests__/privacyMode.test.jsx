// @vitest-environment jsdom
// Desktop's privacy mode on the phone (privacy.jsx): names, addresses and numbers masked with filler
// text on the list rows, the reader's header and the mail itself, for screen recordings and public
// places. Turning it on is Premium, keeping it is not (a lapse never unmasks a recording).
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };

vi.mock('../transport.js', () => ({
  daemonCall: vi.fn(async (method) => (method === 'mobile.contacts.top'
    ? { latest: [{ name: 'Petra Novak', address: 'petra@example.com' }], popular: [{ name: 'Jonas Berg', address: 'jonas@example.com' }] }
    : null)),
  listen: vi.fn(async () => () => {}),
}));

const privacy = await import('../privacy.jsx');
const { setPrivacy, maskValue, redactMail, loadPrivacyNames, getPrivacyDict, PrivacyToggle } = privacy;
const { t } = await import('../i18n.js');
const { useMobileStore } = await import('../store.js');
const { RowFace } = await import('../MessageRow.jsx');
const { PREF_DEFAULTS } = await import('../prefs.js');

beforeEach(() => { localStorage.clear(); privacy.usePrivacy.setState({ enabled: false }); });
afterEach(cleanup);

describe('setPrivacy', () => {
  it('needs Premium to turn on, never to turn off, and is remembered', () => {
    expect(setPrivacy(true, false)).toBe('premium');
    expect(privacy.usePrivacy.getState().enabled).toBe(false);
    expect(setPrivacy(true, true)).toBe('ok');
    expect(privacy.usePrivacy.getState().enabled).toBe(true);
    expect(localStorage.getItem('mv-privacy-mode')).toBe('1');
    expect(setPrivacy(false, false)).toBe('ok');
    expect(privacy.usePrivacy.getState().enabled).toBe(false);
  });
});

describe('maskValue', () => {
  it('masks a name or address whole, and only the people in free text', async () => {
    await loadPrivacyNames([{ name: 'Rokas Vault' }]);
    const dict = getPrivacyDict();
    expect(maskValue('Ann Lee', 'name', dict)).toBe('xxx xxx');
    expect(maskValue('ann@lee.io', 'email', dict)).toBe('xxx@xxx.xx');
    expect(maskValue('Lunch with Petra Novak at 12', 'text', dict)).toBe('Lunch with xxxxx xxxxx at 12');
    expect(maskValue('Mail ann@lee.io please', 'text', dict)).toBe('Mail xxx@xxx.xx please');
    expect(maskValue('Signed, Rokas', 'text', dict)).toBe('Signed, xxxxx');
  });
});

describe('redactMail', () => {
  it('masks text mail and html mail, keeping the markup', async () => {
    await loadPrivacyNames([]);
    const dict = getPrivacyDict();
    expect(redactMail({ text: 'Hi Jonas Berg, call +1 415 555 0100' }, dict).text).not.toMatch(/Jonas|555/);
    const { html } = redactMail({ html: '<p>Dear <b>Petra Novak</b>, <a href="mailto:petra@example.com">write</a></p>' }, dict);
    expect(html).toContain('<b>');
    expect(html).not.toMatch(/Petra|petra@/);
  });
});

describe('PrivacyToggle', () => {
  it('is labelled like desktop, opens the paywall without Premium, toggles with it', () => {
    const openPaywall = vi.spyOn(useMobileStore.getState(), 'openPaywall');
    useMobileStore.setState({ premium: { premium: false, source: null, expiresMs: null } });
    render(<PrivacyToggle />);
    const button = screen.getByRole('button', { name: t('privacy.title') });
    expect(button.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(button);
    expect(openPaywall).toHaveBeenCalledWith('privacyMode');
    expect(privacy.usePrivacy.getState().enabled).toBe(false);
    useMobileStore.setState({ premium: { premium: true, source: 'store', expiresMs: null } });
    fireEvent.click(button);
    expect(privacy.usePrivacy.getState().enabled).toBe(true);
    expect(button.getAttribute('aria-pressed')).toBe('true');
  });
});

describe('surfaces', () => {
  const row = { uid: 1, fromName: 'Ann Lee', fromAddress: 'ann@lee.io', subject: 'Call Petra Novak', snippet: 'reach me at ann@lee.io', seen: true, dateMs: 0 };

  it('the list row masks the sender whole and the people in its subject and preview', async () => {
    await loadPrivacyNames([]);
    setPrivacy(true, true);
    render(<RowFace row={row} prefs={{ ...PREF_DEFAULTS, listPreviewLines: 1 }} as="div" />);
    expect(screen.getByText('xxx xxx')).toBeTruthy();
    expect(screen.getByText('Call xxxxx xxxxx')).toBeTruthy();
    expect(screen.getByText('reach me at xxx@xxx.xx')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/Ann|Petra|lee\.io/);
  });

  it('shows everything while off', () => {
    setPrivacy(false, false);
    render(<RowFace row={row} prefs={{ ...PREF_DEFAULTS, listPreviewLines: 1 }} as="div" />);
    expect(screen.getByText('Ann Lee')).toBeTruthy();
    expect(screen.getByText('Call Petra Novak')).toBeTruthy();
  });
});
