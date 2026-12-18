// @vitest-environment jsdom
// Settings > Appearance > App icon (`appIcon`): the picker switches the home screen icon through
// the shell (`mobile_app_icon`) and stores the choice; every preference read keeps the OS icon on
// the stored one (so a desktop import applies it), calling the shell only when it changes.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import React from 'react';
import { render, screen, within, cleanup, act, waitFor, fireEvent } from '@testing-library/react';

const shell = vi.hoisted(() => ({ prefs: {}, icons: [], fail: false }));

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
    if (shell.fail) throw Object.assign(new Error('no'), { code: 'INTERNAL' });
    shell.icons.push(icon);
  }),
}));

beforeEach(() => {
  vi.resetModules();
  shell.prefs = {};
  shell.icons = [];
  shell.fail = false;
});
afterEach(cleanup);

describe('app icon', () => {
  it('shows the full-bleed iOS artwork for every iPhone picker option', async () => {
    const agent = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (iPhone)');
    try {
      const { default: Appearance } = await import('../settings/Appearance.jsx');
      const { APP_ICON_NAMES } = await import('../appIcon.js');
      const { container } = render(<Appearance />);
      const images = container.querySelectorAll('.app-icon-options img');
      expect(Array.from(images, img => img.getAttribute('src'))).toEqual(
        APP_ICON_NAMES.map(name => expect.stringContaining(`/ios-icons/${name}.png`))
      );
    } finally {
      agent.mockRestore();
    }
  });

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

  it('the picker switches the icon and stores it; a refusal says so and keeps the old one', async () => {
    const { default: Appearance } = await import('../settings/Appearance.jsx');
    const { useMobileStore } = await import('../store.js');
    const { t } = await import('../i18n.js');
    // Desktop's App icon row, in Appearance > Colors.
    const icon = (name) => within(screen.getByRole('group', { name: t('settings.icons.title') })).getByRole('button', { name: t(`settings.icons.${name}`) });
    render(<Appearance />);
    expect(icon('blue').getAttribute('aria-pressed')).toBe('true');
    await act(async () => { fireEvent.click(icon('teal')); });
    await waitFor(() => expect(shell.prefs.appIcon).toBe('teal'));
    expect(shell.icons[0]).toBe('teal');
    expect(useMobileStore.getState().prefs.appIcon).toBe('teal');
    await waitFor(() => expect(icon('teal').getAttribute('aria-pressed')).toBe('true'));

    shell.fail = true;
    await act(async () => { fireEvent.click(icon('purple')); });
    await waitFor(() => expect(screen.getByText(t('settings.icons.error'))).toBeTruthy());
    expect(shell.prefs.appIcon).toBe('teal');
  });
});

// iOS answers the switch only after its own notice is dismissed: the tick moves to the tapped icon
// at once, and back only if the switch fails.
it('ticks the tapped icon while iOS is still switching, and untick it on a failure', async () => {
  const { setAppIcon } = await import('../transport.js');
  const { default: Appearance } = await import('../settings/Appearance.jsx');
  const { t } = await import('../i18n.js');
  const icon = (name) => within(screen.getByRole('group', { name: t('settings.icons.title') })).getByRole('button', { name: t(`settings.icons.${name}`) });
  let finish;
  setAppIcon.mockImplementationOnce(() => new Promise((resolve, reject) => { finish = { resolve, reject }; }));
  render(<Appearance />);
  await act(async () => { fireEvent.click(icon('red')); });
  expect(icon('red').getAttribute('aria-pressed')).toBe('true');
  expect(icon('blue').getAttribute('aria-pressed')).toBe('false');
  await act(async () => { finish.reject(Object.assign(new Error('no'), { code: 'INTERNAL' })); });
  await waitFor(() => expect(icon('blue').getAttribute('aria-pressed')).toBe('true'));
  expect(icon('red').getAttribute('aria-pressed')).toBe('false');
});

it('offers and saves all seven additional icon colors', async () => {
  const { default: Appearance } = await import('../settings/Appearance.jsx');
  const { t } = await import('../i18n.js');
  render(<Appearance />);
  for (const name of ['red', 'blue', 'green', 'sand', 'clay', 'sage', 'stone']) {
    const group = screen.getByRole('group', { name: t('settings.icons.title') });
    await act(async () => fireEvent.click(within(group).getByRole('button', { name: t(`settings.icons.${name}`) })));
    await waitFor(() => expect(shell.prefs.appIcon).toBe(name));
    expect(shell.icons).toContain(name);
  }
});
