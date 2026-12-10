// @vitest-environment jsdom
// Desktop's BIMI sender logo (email/BimiLogo.jsx) in the phone viewer: asked of the engine
// (`mobile.bimi.logo`, bimi.rs) only for a message that carries Authentication-Results, once per
// domain and verdict this session; only an SVG data URI is drawn.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, act } from '@testing-library/react';
import BimiLogo, { _resetBimi } from '../BimiLogo.jsx';
import { daemonCall } from '../transport.js';
import { t } from '../i18n.js';

vi.mock('../transport.js', () => ({
  daemonCall: vi.fn(),
  listen: vi.fn(() => () => {}),
}));

const AUTH = 'mx.test; dmarc=pass header.from=brand.test';
const SVG = 'data:image/svg+xml;base64,PHN2Zy8+';
const flush = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });

beforeEach(() => _resetBimi());
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('BIMI logo on the phone', () => {
  it('asks the engine with the domain and verdict, and draws the logo', async () => {
    daemonCall.mockResolvedValue({ logo: SVG });
    render(<BimiLogo accountId="a1" address="News@Brand.test" auth={AUTH} />);
    await flush();
    expect(daemonCall).toHaveBeenCalledWith('mobile.bimi.logo', { accountId: 'a1', domain: 'brand.test', authenticationResults: AUTH });
    expect(screen.getByRole('img', { name: t('bimi.logoAlt', { domain: 'brand.test' }) }).getAttribute('src')).toBe(SVG);
  });

  it('asks once per domain and verdict', async () => {
    daemonCall.mockResolvedValue({ logo: SVG });
    const r = render(<BimiLogo accountId="a1" address="a@brand.test" auth={AUTH} />);
    await flush();
    r.unmount();
    render(<BimiLogo accountId="a1" address="b@brand.test" auth={AUTH} />);
    await flush();
    expect(daemonCall).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-mv-bimi]')).not.toBeNull();
  });

  it('asks nothing without Authentication-Results and draws nothing but SVG', async () => {
    render(<BimiLogo accountId="a1" address="a@brand.test" auth={null} />);
    await flush();
    expect(daemonCall).not.toHaveBeenCalled();
    daemonCall.mockResolvedValue({ logo: 'data:text/html;base64,PHNjcmlwdD4=' });
    render(<BimiLogo accountId="a1" address="a@other.test" auth="mx.test; dmarc=pass header.from=other.test" />);
    await flush();
    expect(document.querySelector('[data-mv-bimi]')).toBeNull();
  });
});
