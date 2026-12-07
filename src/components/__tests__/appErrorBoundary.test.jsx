// @vitest-environment jsdom
//
// CASA 6.2.1 / 4.1.4: the window's last-resort boundary shows the error text
// and its stack in development builds only. A production build shows catalog
// text and Reload, never exception text or stack frames.

import { describe, it, expect, vi, afterEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { AppErrorBoundary } from '../AppErrorBoundary';
import { t } from '../../i18n';

const SECRET = 'TypeError: cannot read token of undefined at VaultKey.derive';

function Throws() {
  const e = new Error(SECRET);
  e.stack = `${SECRET}\n    at derive (src/vault/key.js:12:3)\n    at render (src/App.jsx:99:1)`;
  throw e;
}

function crash(props = {}) {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const onCaught = vi.fn();
  render(<AppErrorBoundary onCaught={onCaught} {...props}><Throws /></AppErrorBoundary>);
  return { text: screen.getByRole('alert').textContent, onCaught };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('AppErrorBoundary', () => {
  it('a production build shows catalog text and Reload, no error text or stack', () => {
    vi.stubEnv('DEV', false);
    expect(import.meta.env.DEV).toBe(false); // the stub took: this is the default path
    const { text, onCaught } = crash();
    expect(text).toContain(t('chunkError.appFailed'));
    expect(screen.getByRole('button', { name: t('chunkError.reload') })).toBeTruthy();
    expect(text).not.toMatch(/TypeError|VaultKey|derive|key\.js|App\.jsx|cannot read/);
    expect(screen.queryByTestId('error-boundary-detail')).toBeNull();
    expect(screen.queryByTestId('error-boundary-stack')).toBeNull();
    expect(onCaught).toHaveBeenCalled();
  });

  it('verbose={false} hides the detail even in a development build', () => {
    vi.stubEnv('DEV', true);
    const { text } = crash({ verbose: false });
    expect(text).not.toMatch(/TypeError|VaultKey|key\.js/);
  });

  it('a development build shows the error text and its stack', () => {
    vi.stubEnv('DEV', true);
    crash();
    expect(screen.getByTestId('error-boundary-detail').textContent).toContain(SECRET);
    expect(screen.getByTestId('error-boundary-stack').textContent).toContain('src/vault/key.js:12:3');
  });

  it('Reload reloads the window', () => {
    vi.stubEnv('DEV', false);
    const reload = vi.fn();
    const original = window.location;
    Object.defineProperty(window, 'location', { configurable: true, value: { ...original, reload } });
    try {
      crash();
      fireEvent.click(screen.getByRole('button', { name: t('chunkError.reload') }));
      expect(reload).toHaveBeenCalled();
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: original });
    }
  });
});
