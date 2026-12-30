// @vitest-environment jsdom
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { parseKeybinding } from '../ShortcutsModal';
import { formatKeybindingDisplay } from '../settings/ShortcutsSettings';
import { shortcutText } from '../../utils/shortcutParts';
import { DEFAULT_SHORTCUTS } from '../../stores/settingsStore';

const on = platform => vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform);
afterEach(() => vi.restoreAllMocks());

describe('shortcut display off a Mac', () => {
  beforeEach(() => { on('Win32'); });
  it('names the keys of the keyboard at hand', () => {
    expect(parseKeybinding(DEFAULT_SHORTCUTS.togglePrivacyMode)).toEqual(['Ctrl', 'Shift', 'P']);
    expect(formatKeybindingDisplay('Alt+Shift+ArrowUp')).toBe('Alt+Shift+ArrowUp');
    expect(shortcutText('press \u2318Z, not \u2318,')).toBe('press Ctrl+Z, not Ctrl+,');
  });
});

describe('shortcut display', () => {
  beforeEach(() => { on('MacIntel'); });
  it('shows Shift for the privacy binding in the shortcuts modal', () => {
    expect(parseKeybinding(DEFAULT_SHORTCUTS.togglePrivacyMode)).toEqual(['⌘', '⇧', 'P']);
  });
  it('shows Shift for the privacy binding in settings', () => {
    expect(formatKeybindingDisplay(DEFAULT_SHORTCUTS.togglePrivacyMode)).toBe('⌘⇧P');
  });
  it('leaves other bindings alone', () => {
    expect(parseKeybinding('Meta+,')).toEqual(['⌘', ',']);
    expect(parseKeybinding('Meta+z')).toEqual(['⌘', 'z']);
    expect(formatKeybindingDisplay('Meta+z')).toBe('⌘z');
    expect(formatKeybindingDisplay('j')).toBe('j');
    expect(formatKeybindingDisplay('g i')).toBe('g then i');
  });
});
