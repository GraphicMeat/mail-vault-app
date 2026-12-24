// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';

const order = vi.hoisted(() => []);
vi.mock('../BlitzTiles', () => ({
  default: React.forwardRef((p, _ref) => { order.push('tiles'); return <div data-testid="tiles-stub" />; }),
}));
vi.mock('../prepass/privacyDict', () => ({ usePrivacyDict: () => ({ active: false, dict: null, hold: false }) }));
vi.mock('../service', () => ({ fontsRender: vi.fn(async (f) => { order.push(`fonts:${f.join(',')}`); return { registered: f }; }) }));
vi.mock('../../../services/fontService', () => ({
  downloadFont: vi.fn().mockResolvedValue(undefined),
  installedFonts: vi.fn().mockResolvedValue(['Lora']),
}));
import { downloadFont, installedFonts } from '../../../services/fontService';
import BlitzBody from '../BlitzBody';
import { _resetDocRegistryForTest } from '../surfaces/docRegistry';
import '../../../services/workflows/bindStoreActions';

beforeEach(() => { order.length = 0; vi.clearAllMocks(); });
afterEach(() => { cleanup(); _resetDocRegistryForTest(); });

describe('BlitzBody mail fonts', () => {
  it('sends installed families before the tiles get the body, and downloads nothing', async () => {
    render(<BlitzBody surface="reader" messageKey="k-fonts" theme={{ dark: false, palette: 'graphite' }} onLink={vi.fn()} sizing="content"
      bodyHtml={'<p style="font-family: Lora">a</p><p style="font-family: Merriweather">b</p>'} plainText="a b" />);
    await screen.findByTestId('tiles-stub');
    expect(order.indexOf('fonts:Lora')).toBeLessThan(order.indexOf('tiles'));
    await new Promise(r => setTimeout(r, 120));
    expect(order.filter(o => o.startsWith('fonts:'))).toEqual(['fonts:Lora']);
    expect(downloadFont).not.toHaveBeenCalled();
  });

  it('a hanging fonts.list does not hold the body back', async () => {
    installedFonts.mockImplementation(() => new Promise(() => {}));
    render(<BlitzBody surface="reader" messageKey="k-fonts-hang" theme={{ dark: false, palette: 'graphite' }} onLink={vi.fn()} sizing="content"
      bodyHtml={'<p style="font-family: Lora">a</p>'} plainText="a" />);
    await screen.findByTestId('tiles-stub', {}, { timeout: 1500 });
    installedFonts.mockResolvedValue(['Lora']);
  });
});
