// @vitest-environment jsdom
// Settings to another device by QR code: what goes in, what the review says, what applying changes.
import { beforeEach, expect, it, vi } from 'vitest';

const daemon = vi.hoisted(() => ({ daemonCall: vi.fn() }));
vi.mock('../../daemonClient', () => daemon);
vi.mock('../../../stores/safeStorage', async original => ({ ...(await original()), flushSafeStorage: vi.fn(async () => {}) }));

const { useSettingsStore } = await import('../../../stores/settingsStore');
const { useThemeStore } = await import('../../../stores/themeStore');
const { applySettingsCode, reviewSettings, settingsQr } = await import('../copySettings');

const here = [{ id: 'h1', email: 'Al@Example.test', password: 'secret-1', imapHost: 'imap.example.test' }];
const start = useSettingsStore.getInitialState();
const state = () => useSettingsStore.getState();
const bundle = (over = {}) => ({
  formatVersion: 1,
  accounts: [{ id: 't1', email: 'al@example.test' }, { id: 't2', email: 'other@example.test' }],
  accountSettings: {
    signatures: { t1: { html: 'Theirs', text: 'Theirs', enabled: true }, t2: { html: 'x' } },
    aliases: { t1: [{ address: 'sales@example.test', name: 'Sales', source: 'manual' }] },
    accountColors: { t1: '#112233' },
  },
  appSettings: { emailTemplates: [{ id: 'a', name: 'Hi', body: 'Theirs' }], layoutMode: 'two-column', hideViewMailViews: ['v1', 'gone'], viewNotifications: { v1: 'mobile', gone: 'none' }, notificationSettings: { sound: 'none' } },
  theme: 'dark',
  appConfig: { tags: [{ id: 'g' }], fields: [], views: [{ id: 'v1' }], autoTagRules: [], contacts: 'BEGIN:VCARD\nEND:VCARD\nBEGIN:VCARD\nEND:VCARD\n' },
  aiEndpointKey: 'sk-1',
  ...over,
});

beforeEach(() => {
  daemon.daemonCall.mockReset().mockResolvedValue({ viewIds: { v1: 'mine' } });
  useSettingsStore.setState({ ...start, signatures: {}, aliases: {}, emailTemplates: [] }, true);
  useThemeStore.getState().setTheme('light');
});

it('sends the settings with each account\'s id and address only, and not whether notifications are on', async () => {
  useSettingsStore.setState({
    signatures: { h1: { html: 'Mine', text: 'Mine', enabled: true } }, emailTemplates: [{ id: 'a', name: 'Hi', body: 'Hello' }],
    notificationSettings: { ...start.notificationSettings, enabled: true },
  });
  await settingsQr({ password: 'correct horse battery', accounts: here });
  const [method, { password, bundle: sent }] = daemon.daemonCall.mock.calls[0];
  expect([method, password]).toEqual(['transfer.settings_qr', 'correct horse battery']);
  expect(sent.accounts).toEqual([{ id: 'h1', email: 'Al@Example.test' }]);
  expect(JSON.stringify(sent)).not.toContain('secret-1');
  expect(sent.accountSettings.signatures.h1.html).toBe('Mine');
  expect(sent.appSettings.emailTemplates).toHaveLength(1);
  expect(sent.appSettings.notificationSettings).not.toHaveProperty('enabled');
});

it('says what each part adds and whose settings it would replace, and which accounts are not here', () => {
  useSettingsStore.setState({ signatures: { h1: { html: 'Mine', text: 'Mine', enabled: true } }, emailTemplates: [{ id: 'z', name: 'Hi', body: 'Mine' }] });
  const { parts, missing } = reviewSettings(bundle(), here);
  expect(missing).toEqual(['other@example.test']);
  expect(parts).toEqual([
    { id: 'templates', count: 1, replaces: [] },
    { id: 'signatures', count: 1, replaces: ['Al@Example.test'] },
    { id: 'views', count: 2, replaces: [] },
    { id: 'contacts', count: 2, replaces: [] },
    { id: 'accounts', count: 1, replaces: [] },
    { id: 'app', count: 1, replaces: true },
  ]);
});

it('does not call an equal signature or template a change', () => {
  const same = { html: 'Theirs', text: 'Theirs', enabled: true };
  useSettingsStore.setState({ signatures: { h1: same }, emailTemplates: [{ id: 'z', name: 'Hi', body: 'Theirs' }] });
  const { parts } = reviewSettings(bundle(), here);
  expect(parts.find(p => p.id === 'templates')).toBeUndefined();
  expect(parts.find(p => p.id === 'signatures').replaces).toEqual([]);
});

it('adds templates and other addresses beside the ones here', async () => {
  useSettingsStore.setState({
    emailTemplates: [{ id: 'a', name: 'Hi', body: 'Mine' }],
    aliases: { h1: [{ address: 'me@example.test', name: 'Me', source: 'manual' }] },
  });
  await applySettingsCode(bundle(), { chosen: ['templates', 'signatures'], accounts: here });
  const { emailTemplates, aliases, signatures } = state();
  expect(emailTemplates.map(tpl => [tpl.name, tpl.body])).toEqual([['Hi', 'Mine'], ['Hi (2)', 'Theirs']]);
  expect(new Set(emailTemplates.map(tpl => tpl.id)).size).toBe(2);
  expect(aliases.h1.map(alias => alias.address)).toEqual(['me@example.test', 'sales@example.test']);
  expect(signatures).toEqual({ h1: { html: 'Theirs', text: 'Theirs', enabled: true } });
});

it('leaves what was not chosen as it is', async () => {
  useSettingsStore.setState({ signatures: { h1: { html: 'Mine' } }, layoutMode: 'three-column', accountColors: { h1: '#ffffff' } });
  await applySettingsCode(bundle(), { chosen: ['templates'], accounts: here });
  expect(state()).toMatchObject({ signatures: { h1: { html: 'Mine' } }, layoutMode: 'three-column', accountColors: { h1: '#ffffff' } });
  expect(useThemeStore.getState().theme).toBe('light');
  const [, params] = daemon.daemonCall.mock.calls.find(([method]) => method === 'transfer.apply_config');
  expect(params).toEqual({ appConfig: {}, accountMap: { t1: 'h1' }, aiEndpointKey: undefined });
});

it('applies the look, with views under their ids here, and the parts the daemon holds', async () => {
  useSettingsStore.setState({ viewNotifications: { mine: 'both', other: 'desktop' } });
  const result = await applySettingsCode(bundle(), { chosen: ['app', 'views', 'contacts'], accounts: here });
  expect(result).toEqual({ settingsError: false, aiKeyError: false, contactsError: false });
  expect(state()).toMatchObject({ layoutMode: 'two-column', hideViewMailViews: ['mine'] });
  expect(state().viewNotifications).toEqual({ mine: 'mobile', other: 'desktop' });
  expect(state().notificationSettings.sound).toBe('none');
  expect(useThemeStore.getState().theme).toBe('dark');
  expect(state().emailTemplates).toEqual([]);
  expect(daemon.daemonCall).toHaveBeenCalledWith('transfer.apply_config', expect.objectContaining({
    aiEndpointKey: 'sk-1', appConfig: expect.objectContaining({ views: [{ id: 'v1' }], contacts: expect.stringContaining('VCARD') }),
  }));
});

it('changes nothing here when the daemon refuses', async () => {
  daemon.daemonCall.mockRejectedValue(new Error('no'));
  await expect(applySettingsCode(bundle(), { chosen: ['app', 'templates'], accounts: here })).rejects.toThrow('no');
  expect(state().layoutMode).toBe(start.layoutMode);
  expect(state().emailTemplates).toEqual([]);
});
