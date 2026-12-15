// @vitest-environment jsdom
// New mail notifications start the way Apple Mail's do: once an account is here, the system is
// asked one time; a yes turns MailVault's notifications on. Nothing is asked again after that,
// and a switch already on, or turned off by the user, is left alone.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const shell = vi.hoisted(() => ({ settings: { notifications: 'off' }, granted: true, calls: [] }));

vi.mock('../transport.js', () => ({
  daemonCall: vi.fn(async (method, params) => {
    shell.calls.push([method, params]);
    if (method === 'mobile.settings.get') return { ...shell.settings };
    if (method === 'mobile.settings.set') { Object.assign(shell.settings, params); return { ...shell.settings }; }
    return {};
  }),
  requestNotificationPermission: vi.fn(async () => { shell.calls.push(['ask']); return { granted: shell.granted }; }),
}));

const { askNotificationsOnce, ASKED_KEY } = await import('../notifyAsk.js');

beforeEach(() => {
  window.localStorage.clear();
  shell.settings = { notifications: 'off' };
  shell.granted = true;
  shell.calls = [];
});

describe('askNotificationsOnce', () => {
  it('asks the system once and turns notifications on when allowed', async () => {
    expect(await askNotificationsOnce()).toBe('on');
    expect(shell.calls).toContainEqual(['ask']);
    expect(shell.settings.notifications).toBe('on');
    shell.calls = [];
    shell.settings.notifications = 'off'; // turned off later by the user
    expect(await askNotificationsOnce()).toBe('asked');
    expect(shell.calls).not.toContainEqual(['ask']);
    expect(shell.settings.notifications).toBe('off');
  });

  it('a no leaves them off, and is not asked again', async () => {
    shell.granted = false;
    expect(await askNotificationsOnce()).toBe('denied');
    expect(shell.settings.notifications).toBe('off');
    expect(window.localStorage.getItem(ASKED_KEY)).toBe('1');
    shell.calls = [];
    await askNotificationsOnce();
    expect(shell.calls).not.toContainEqual(['ask']);
  });

  it('leaves notifications already on alone, asking nothing', async () => {
    shell.settings.notifications = 'on';
    expect(await askNotificationsOnce()).toBe('on');
    expect(shell.calls).not.toContainEqual(['ask']);
  });
});
