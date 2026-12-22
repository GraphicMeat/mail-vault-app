import { describe, expect, it, vi } from 'vitest';

vi.mock('../safeStorage', () => ({
  safeStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
}));

const { useSettingsStore, _mergePersistedSettings, DEFAULT_SOCIAL_EXPORT, migrateSettings } = await import('../settingsStore');

describe('social export style', () => {
  it('starts on the defaults', () => {
    expect(useSettingsStore.getState().socialExport).toEqual(DEFAULT_SOCIAL_EXPORT);
  });

  it('stores a patch, but never the redact choice or an own image', () => {
    const { setSocialExport } = useSettingsStore.getState();
    setSocialExport({ size: 'story', background: { type: 'solid', id: 'black' } });
    setSocialExport({ redact: false, background: { type: 'image', image: {} } });
    const s = useSettingsStore.getState().socialExport;
    expect(s).toMatchObject({ size: 'story', background: { type: 'solid', id: 'black' } });
    expect(s).not.toHaveProperty('redact');
  });

  it('a stored style survives a reload; missing keys and an image background fall back', () => {
    const current = useSettingsStore.getState();
    const merged = _mergePersistedSettings({ socialExport: { padding: 120, background: { type: 'image' } } }, current).socialExport;
    expect(merged).toEqual({ ...DEFAULT_SOCIAL_EXPORT, padding: 120 });
  });

  it('drops the old `theme` key: the choices are appTheme and mailTheme', () => {
    const merged = _mergePersistedSettings({ socialExport: { theme: 'dark' } }, useSettingsStore.getState()).socialExport;
    expect(merged).not.toHaveProperty('theme');
  });

  it('appTheme: follows the app by default, keeps light or dark, drops anything else', () => {
    expect(DEFAULT_SOCIAL_EXPORT.appTheme).toBeNull();
    const merge = (socialExport) => _mergePersistedSettings({ socialExport }, useSettingsStore.getState()).socialExport;
    expect(merge({ appTheme: 'light' }).appTheme).toBe('light');
    expect(merge({ appTheme: 'dark' }).appTheme).toBe('dark');
    for (const junk of ['sepia', 5, {}, undefined, null]) expect(merge({ appTheme: junk }).appTheme).toBeNull();
    const { setSocialExport } = useSettingsStore.getState();
    setSocialExport({ appTheme: 'light' });
    expect(useSettingsStore.getState().socialExport.appTheme).toBe('light');
    setSocialExport({ appTheme: 'blue' });
    expect(useSettingsStore.getState().socialExport.appTheme).toBeNull();
  });

  it('mailTheme: follows the Appearance by default, keeps light or dark, drops anything else', () => {
    expect(DEFAULT_SOCIAL_EXPORT.mailTheme).toBeNull();
    const merge = (socialExport) => _mergePersistedSettings({ socialExport }, useSettingsStore.getState()).socialExport;
    expect(merge({ mailTheme: 'light' }).mailTheme).toBe('light');
    expect(merge({ mailTheme: 'dark' }).mailTheme).toBe('dark');
    for (const junk of ['sepia', 5, {}, undefined, null]) expect(merge({ mailTheme: junk }).mailTheme).toBeNull();
    const { setSocialExport } = useSettingsStore.getState();
    setSocialExport({ mailTheme: 'dark' });
    expect(useSettingsStore.getState().socialExport.mailTheme).toBe('dark');
    setSocialExport({ mailTheme: 'blue' });
    expect(useSettingsStore.getState().socialExport.mailTheme).toBeNull();
  });

  it('corners start at the macOS window radius, 12', () => {
    expect(DEFAULT_SOCIAL_EXPORT.radius).toBe(12);
    expect(useSettingsStore.getState().socialExport.radius).toBe(12);
  });

  it('keeps a saved radius as the user\'s choice (no migration of an old 26)', () => {
    const merged = _mergePersistedSettings({ socialExport: { radius: 26 } }, useSettingsStore.getState()).socialExport;
    expect(merged.radius).toBe(26);
  });

  it('width: the export column by default, clamped to the slider, anything not a number is the default', () => {
    expect(DEFAULT_SOCIAL_EXPORT.width).toBe(820);
    const merge = (width) => _mergePersistedSettings({ socialExport: { width } }, useSettingsStore.getState()).socialExport.width;
    expect(merge(1200)).toBe(1200);
    expect(merge(100)).toBe(480);
    expect(merge(5000)).toBe(1600);
    expect(merge('1200')).toBe(820);
    expect(merge(Number.NaN)).toBe(820);
    expect(merge(undefined)).toBe(820);
  });

  it('senderDetails and links: off by default, kept as booleans, anything else is off', () => {
    expect(DEFAULT_SOCIAL_EXPORT).toMatchObject({ senderDetails: false, links: false });
    const merge = (socialExport) => _mergePersistedSettings({ socialExport }, useSettingsStore.getState()).socialExport;
    expect(merge({ senderDetails: true, links: true })).toMatchObject({ senderDetails: true, links: true });
    expect(merge({ senderDetails: false, links: false })).toMatchObject({ senderDetails: false, links: false });
    for (const junk of ['true', 1, {}, null, undefined]) {
      expect(merge({ senderDetails: junk, links: junk })).toMatchObject({ senderDetails: false, links: false });
    }
    const { setSocialExport } = useSettingsStore.getState();
    setSocialExport({ links: true });
    expect(useSettingsStore.getState().socialExport.links).toBe(true);
    setSocialExport({ links: 'yes', senderDetails: true });
    expect(useSettingsStore.getState().socialExport).toMatchObject({ links: false, senderDetails: true });
  });
});

describe('social export branding and To row', () => {
  const merge = (socialExport) => _mergePersistedSettings({ socialExport }, useSettingsStore.getState()).socialExport;
  const PNG = 'data:image/png;base64,iVBORw0KGgo=';

  it('defaults: MailVault lockup shown, no own image, To row shown', () => {
    expect(DEFAULT_SOCIAL_EXPORT).toMatchObject({ brand: 'default', brandImage: null, hideTo: false });
  });

  it('brand keeps default | none | image, anything else is default', () => {
    for (const ok of ['default', 'none']) expect(merge({ brand: ok }).brand).toBe(ok);
    expect(merge({ brand: 'image', brandImage: PNG })).toMatchObject({ brand: 'image', brandImage: PNG });
    for (const junk of ['x', 5, {}, null, undefined]) expect(merge({ brand: junk }).brand).toBe('default');
  });

  it('an own image needs a stored image data URL: image without one falls back to default', () => {
    expect(merge({ brand: 'image' })).toMatchObject({ brand: 'default', brandImage: null });
    expect(merge({ brand: 'image', brandImage: 'https://x.test/a.png' })).toMatchObject({ brand: 'default', brandImage: null });
    expect(merge({ brand: 'image', brandImage: 'data:text/html;base64,AA==' })).toMatchObject({ brand: 'default', brandImage: null });
  });

  it('a stored image survives while another brand is picked, so switching back is one click', () => {
    const { setSocialExport } = useSettingsStore.getState();
    setSocialExport({ brand: 'image', brandImage: PNG });
    setSocialExport({ brand: 'none' });
    expect(useSettingsStore.getState().socialExport).toMatchObject({ brand: 'none', brandImage: PNG });
    setSocialExport({ brand: 'image' });
    expect(useSettingsStore.getState().socialExport.brand).toBe('image');
  });

  it('hideTo is a boolean, anything else is off', () => {
    expect(merge({ hideTo: true }).hideTo).toBe(true);
    for (const junk of ['true', 1, {}, null, undefined]) expect(merge({ hideTo: junk }).hideTo).toBe(false);
  });

  it('foldQuotes is a boolean, off unless true', () => {
    expect(DEFAULT_SOCIAL_EXPORT.foldQuotes).toBe(false);
    expect(merge({ foldQuotes: true }).foldQuotes).toBe(true);
    expect(merge({ foldQuotes: 1 }).foldQuotes).toBe(false);
  });
});

describe('social export radius migration (v15 -> v16)', () => {
  it('moves the old macOS default of 26 to 12', () => {
    expect(migrateSettings({ socialExport: { radius: 26, padding: 40 } }, 15).socialExport).toEqual({ radius: 12, padding: 40 });
  });

  it('leaves any other radius, and settings already on v16', () => {
    expect(migrateSettings({ socialExport: { radius: 18 } }, 15).socialExport.radius).toBe(18);
    expect(migrateSettings({ socialExport: { radius: 26 } }, 16).socialExport.radius).toBe(26);
    expect(migrateSettings({}, 15).socialExport).toBeUndefined();
  });
});
