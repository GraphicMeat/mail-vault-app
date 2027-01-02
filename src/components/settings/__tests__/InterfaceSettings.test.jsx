// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
import { InterfaceSettings } from '../InterfaceSettings';
import { RegularAppearance } from '../regular/RegularSettings';

afterEach(() => { cleanup(); invoke.mockReset(); });
const answers = (state, choose = () => new Promise(() => {})) => invoke.mockImplementation(name => (name === 'interface_state' ? state() : choose()));

describe('the Blood switch', () => {
  it('is not there in a copy without Blood, nor where nobody answers (phone)', async () => {
    for (const state of [() => Promise.resolve({ available: false, blood: false }), () => Promise.reject(new Error('no such command'))]) {
      answers(state);
      const { container } = render(<InterfaceSettings />);
      await Promise.resolve(); await Promise.resolve();
      expect(container.innerHTML).toBe('');
      cleanup();
    }
  });

  it('asks for the other interface, and says so when that failed', async () => {
    answers(() => Promise.resolve({ available: true, blood: false }), () => Promise.reject(new Error('disk full')));
    render(<InterfaceSettings />);
    fireEvent.click(await screen.findByTestId('setting-blood'));
    expect(invoke).toHaveBeenLastCalledWith('interface_choose', { blood: true });
    expect(await screen.findByRole('alert')).toBeTruthy();
  });

  it('stands on the simple Appearance page too, where a person looks first', async () => {
    answers(() => Promise.resolve({ available: true, blood: false }));
    render(<RegularAppearance onEnableAdvanced={() => {}} />);
    expect(await screen.findByTestId('setting-blood')).toBeTruthy();
  });
});
