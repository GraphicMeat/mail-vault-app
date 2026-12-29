// src/components/settings/__tests__/premiumFeatureList.test.jsx
// @vitest-environment jsdom

import { describe, it, expect, vi, afterEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { PREMIUM_FEATURES } from '../../../data/premiumFeatures.js';
import { PremiumFeatureList } from '../PremiumFeatureList';
import { MOBILE_PAGES, onPhone } from '../settingsManifest';

afterEach(cleanup);

describe('PremiumFeatureList', () => {
  it('lists the multi-folder search upgrade once and opens storage settings', () => {
    const searchFeatures = PREMIUM_FEATURES.filter(f => f.id === 'fast-multi-folder-search');
    expect(searchFeatures).toHaveLength(1);
    expect(searchFeatures[0]).toMatchObject({
      titleKey: 'premium.fastMultiFolderSearch.title',
      blurbKey: 'premium.fastMultiFolderSearch.blurb',
      tab: 'storage',
    });

    const onNavigate = vi.fn();
    render(<PremiumFeatureList isPremium={false} onNavigate={onNavigate} />);
    const row = screen.getByTestId('premium-feature-fast-multi-folder-search');
    expect(row).toBeTruthy();
    fireEvent.click(row.querySelector('button'));
    expect(onNavigate).toHaveBeenCalledWith('storage', undefined);
  });

  it('lists every premium feature, tracker removal included', () => {
    render(<PremiumFeatureList isPremium={false} onNavigate={() => {}} />);
    for (const f of PREMIUM_FEATURES) {
      expect(screen.getByTestId(`premium-feature-${f.id}`)).toBeTruthy();
    }
    expect(screen.getByTestId('premium-feature-tracker-blocking').textContent)
      .toMatch(/Tracker removal/);
  });

  it('every title links to the website page about it, which opens in the browser', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue({});
    for (const brief of [true, false]) {
      render(<PremiumFeatureList isPremium brief={brief} />);
      for (const f of PREMIUM_FEATURES) {
        const link = screen.getByTestId(`premium-feature-${f.id}`).querySelector('a');
        expect(link.href).toBe(`https://mailvaultapp.com/premium/en.html?utm_source=app&utm_medium=premium_list#premium-${f.id}`);
      }
      fireEvent.click(screen.getByTestId('premium-feature-cleanup').querySelector('a'));
      expect(open).toHaveBeenLastCalledWith(expect.stringContaining('#premium-cleanup'), '_blank');
      cleanup();
    }
    open.mockRestore();
  });

  it('navigates to the feature\'s own settings tab', () => {
    const onNavigate = vi.fn();
    render(<PremiumFeatureList isPremium onNavigate={onNavigate} />);
    const row = screen.getByTestId('premium-feature-tracker-blocking');
    fireEvent.click(row.querySelector('button'));
    expect(onNavigate).toHaveBeenCalledWith('tracking', undefined);
  });

  it('offers no button for a feature with no settings surface', () => {
    render(<PremiumFeatureList isPremium onNavigate={() => {}} />);
    expect(screen.getByTestId('premium-feature-export-image').querySelector('button')).toBeNull();
  });

  it('marks rows locked without a subscription and included with one', () => {
    const { rerender } = render(<PremiumFeatureList isPremium={false} onNavigate={() => {}} />);
    expect(screen.getByTestId('premium-feature-cleanup').dataset.state).toBe('locked');
    rerender(<PremiumFeatureList isPremium onNavigate={() => {}} />);
    expect(screen.getByTestId('premium-feature-cleanup').dataset.state).toBe('included');
  });

  it('sells on a phone only what the phone app does', () => {
    vi.stubEnv('ARIA_PHONE', true);
    render(<PremiumFeatureList isPremium={false} onNavigate={() => {}} />);
    for (const f of PREMIUM_FEATURES.filter((x) => x.tab)) {
      const row = screen.queryByTestId(`premium-feature-${f.id}`);
      if (!onPhone(MOBILE_PAGES[f.tab])) expect(row, f.id).toBeNull();
    }
    for (const id of ['auto-cleanup', 'server-change', 'portable']) expect(screen.queryByTestId(`premium-feature-${id}`), id).toBeNull();
    for (const id of ['tracker-blocking', 'scheduled-send', 'privacy-mode', 'attachment-search', 'fast-multi-folder-search', 'hoarder']) expect(screen.getByTestId(`premium-feature-${id}`)).toBeTruthy();
    vi.unstubAllEnvs();
  });
});
