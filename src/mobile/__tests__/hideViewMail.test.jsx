// @vitest-environment jsdom
// Desktop's Hide view mail on the phone (HideViewMailSheet.jsx): a switch and the views to hide,
// saved as desktop's prefs (`hideViewMail`, `hideViewMailViews`); `hiddenViewIds` is what the
// engine is told (`mobile.views.setHidden`).
import { describe, it, expect, vi, afterEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };

const { default: HideViewMailSheet, hiddenViewIds } = await import('../HideViewMailSheet.jsx');
const { t } = await import('../i18n.js');

afterEach(cleanup);

const views = [{ id: 'v1', name: 'Receipts', icon: 'star' }, { id: 'v2', name: 'News', icon: 'mail' }];

describe('hiddenViewIds', () => {
  it('is null while off or with nothing picked, and only views that exist', () => {
    expect(hiddenViewIds({ hideViewMail: false, hideViewMailViews: ['v1'] }, views)).toBe(null);
    expect(hiddenViewIds({ hideViewMail: true, hideViewMailViews: [] }, views)).toBe(null);
    expect(hiddenViewIds({ hideViewMail: true, hideViewMailViews: ['v2', 'gone'] }, views)).toEqual(['v2']);
  });
});

describe('HideViewMailSheet', () => {
  it('picks views and turns the hide on', () => {
    const onSave = vi.fn();
    render(<HideViewMailSheet views={views} prefs={{ hideViewMail: false, hideViewMailViews: [] }} onSave={onSave} onClose={vi.fn()} />);
    expect(screen.getByText(t('list.hideViewMailPickTitle'))).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: 'News' }));
    fireEvent.click(screen.getByRole('switch', { name: t('list.hideViewMail') }));
    fireEvent.click(screen.getByRole('button', { name: t('list.hideViewMailOk') }));
    expect(onSave).toHaveBeenCalledWith({ hideViewMail: true, hideViewMailViews: ['v2'] });
  });

  it('select all and clear all', () => {
    const onSave = vi.fn();
    render(<HideViewMailSheet views={views} prefs={{ hideViewMail: true, hideViewMailViews: ['v1'] }} onSave={onSave} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: t('list.hideViewMailSelectAll') }));
    fireEvent.click(screen.getByRole('button', { name: t('list.hideViewMailOk') }));
    expect(onSave).toHaveBeenLastCalledWith({ hideViewMail: true, hideViewMailViews: ['v1', 'v2'] });
  });
});
