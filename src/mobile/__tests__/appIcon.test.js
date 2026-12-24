// @vitest-environment jsdom
// `appIcon`: every preference read keeps the OS icon on the stored one (so a desktop import applies
// it), calling the shell (`mobile_app_icon`) only when it changes.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { waitFor } from '@testing-library/react';

const shell = vi.hoisted(() => ({ prefs: {}, icons: [] }));

vi.mock('../transport.js', () => ({
  daemonCall: vi.fn(async (method, params = {}) => {
    if (method === 'mobile.prefs.get') return { ...shell.prefs };
    if (method === 'mobile.prefs.set') {
      shell.prefs = { ...shell.prefs, ...params };
      return { ...shell.prefs };
    }
    throw Object.assign(new Error(method), { code: 'UNSUPPORTED' });
  }),
  listen: vi.fn(() => () => {}),
  setAppIcon: vi.fn(async (icon) => {
    shell.icons.push(icon);
  }),
}));

beforeEach(() => {
  vi.resetModules();
  shell.prefs = {};
  shell.icons = [];
});

describe('app icon', () => {
  it('a preference read applies the stored icon once, and again only on a change', async () => {
    const { useMobileStore } = await import('../store.js');
    shell.prefs = { appIcon: 'teal' };
    await useMobileStore.getState().loadPrefs();
    await useMobileStore.getState().loadPrefs();
    await waitFor(() => expect(shell.icons).toEqual(['teal']));
    await useMobileStore.getState().setPrefs({ appIcon: 'purple' });
    await waitFor(() => expect(shell.icons).toEqual(['teal', 'purple']));
  });

  it('a failed switch is tried again on the next read', async () => {
    const { followAppIcon } = await import('../appIcon.js');
    const apply = vi.fn().mockRejectedValueOnce(new Error('busy')).mockResolvedValue(undefined);
    followAppIcon({ appIcon: 'teal' }, apply);
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 0));
    followAppIcon({ appIcon: 'teal' }, apply);
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(2));
  });
});
