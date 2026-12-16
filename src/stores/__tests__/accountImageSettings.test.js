import { describe, expect, it, vi } from 'vitest';

vi.mock('../safeStorage', () => ({
  safeStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
}));

const { useSettingsStore, _mergePersistedSettings } = await import('../settingsStore');
const { isAccountImage, ACCOUNT_IMAGE_MAX_CHARS } = await import('../../utils/accountAvatar');

const PNG = 'data:image/png;base64,iVBORw0KGgo=';

describe('account pictures (own pick)', () => {
  it('takes only a small png, jpeg or webp data URL', () => {
    expect(isAccountImage(PNG)).toBe(true);
    expect(isAccountImage('data:image/jpeg;base64,/9j/4AAQ')).toBe(true);
    expect(isAccountImage('data:image/webp;base64,UklGR')).toBe(true);
    expect(isAccountImage('/Users/me/Pictures/me.png')).toBe(false);
    expect(isAccountImage('file:///Users/me/me.png')).toBe(false);
    expect(isAccountImage('https://example.com/me.png')).toBe(false);
    expect(isAccountImage('data:image/svg+xml;base64,PHN2Zy8+')).toBe(false);
    expect(isAccountImage(`data:image/png;base64,${'A'.repeat(ACCOUNT_IMAGE_MAX_CHARS)}`)).toBe(false);
    expect(isAccountImage(null)).toBe(false);
  });

  it('stores a picture per account and refuses anything else', () => {
    const { setAccountImage, clearAccountImage } = useSettingsStore.getState();
    setAccountImage('a1', PNG);
    setAccountImage('a2', '/Users/me/me.png');
    expect(useSettingsStore.getState().accountImages).toEqual({ a1: PNG });
    clearAccountImage('a1');
    expect(useSettingsStore.getState().accountImages).toEqual({});
  });

  it('drops a persisted entry that is not a picture', () => {
    const merged = _mergePersistedSettings({ accountImages: { a1: PNG, a2: 'C:\\me.png', a3: 7 } }, useSettingsStore.getState());
    expect(merged.accountImages).toEqual({ a1: PNG });
    expect(_mergePersistedSettings({ accountImages: 'x' }, useSettingsStore.getState()).accountImages).toEqual({});
  });

  it('looks up Gravatar by default', () => {
    expect(useSettingsStore.getState().gravatarEnabled).toBe(true);
  });
});
