// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MobileDefaultMail } from '../MobileDefaultMail';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each(['Android', 'iPhone', 'iPad'])('opens OS settings on %s and offers instructions after a failure', async os => {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(os);
  const invoke = vi.fn().mockRejectedValueOnce(new Error('Unavailable')).mockResolvedValueOnce(null);
  vi.stubGlobal('__TAURI__', { core: { invoke } });
  render(<MobileDefaultMail />);
  expect(screen.getByText(os === 'Android' ? /email link/ : /Default Apps/)).toBeTruthy();
  const open = screen.getByRole('button', { name: 'Open Settings' });
  fireEvent.click(open);
  expect((await screen.findByRole('status')).textContent).toContain('Open device settings');
  fireEvent.click(open);
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  expect(invoke.mock.calls).toEqual([['mobile_default_mail_settings'], ['mobile_default_mail_settings']]);
});
