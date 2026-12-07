// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
vi.mock('../../services/bodyScan', async (orig) => (await import('../../test/bodyScan')).stubBodyScan(orig));
const { OriginalFrame } = await import('../OriginalFrame');
const { useThemeStore } = await import('../../stores/themeStore');

afterEach(() => { cleanup(); useThemeStore.setState({ palette: 'graphite' }); });
const seed = bg => ({ seed: { bg, text: '#eeeeee', accent: '#8899aa' }, over: {} });

describe('an open message on the Custom palette', () => {
  it('repaints when the custom colours change', () => {
    act(() => {
      useThemeStore.getState().setCustomPalette('dark', seed('#0a1b2c'));
      useThemeStore.getState().setPalette('custom');
    });
    const { container } = render(<OriginalFrame html="<p>Hi</p>" dark title="t" />);
    const frame = () => container.querySelector('iframe');
    expect(frame().getAttribute('srcdoc')).toContain('#0a1b2c');
    act(() => { useThemeStore.getState().setCustomPalette('dark', seed('#2c1b0a')); });
    expect(frame().getAttribute('srcdoc')).toContain('#2c1b0a');
    expect(frame().style.backgroundColor).toBe('rgb(44, 27, 10)');
  });
});
