// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, cleanup } from '@testing-library/react';

// The hook now reads focusStore, which imports the notification bridge.
vi.mock('../../services/api', () => ({
  sendNotification: vi.fn(() => Promise.resolve()),
}));

const { useKeyboardShortcuts, eventToKeyString } = await import('../useKeyboardShortcuts');
const { useSettingsStore, DEFAULT_SHORTCUTS } = await import('../../stores/settingsStore');
const { useFocusStore } = await import('../../stores/focusStore');

function press(target, key) {
  target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
}

describe('useKeyboardShortcuts — typing targets', () => {
  let handlers;

  beforeEach(() => {
    useSettingsStore.setState({
      keyboardShortcuts: { ...DEFAULT_SHORTCUTS },
      keyboardShortcutsEnabled: true,
    });
    handlers = { focusSearch: vi.fn(), compose: vi.fn(), escape: vi.fn() };
    renderHook(() => useKeyboardShortcuts(handlers));
  });

  afterEach(() => {
    cleanup();
    document.body.innerHTML = '';
  });

  it('typing / into an input types a slash instead of focusing search', () => {
    const input = document.createElement('input');
    document.body.appendChild(input);
    press(input, '/');
    expect(handlers.focusSearch).not.toHaveBeenCalled();
  });

  it('typing / into a contenteditable (compose body) is not intercepted', () => {
    const div = document.createElement('div');
    div.contentEditable = 'true';
    document.body.appendChild(div);
    // jsdom does not compute isContentEditable from the attribute
    Object.defineProperty(div, 'isContentEditable', { value: true });
    press(div, '/');
    expect(handlers.focusSearch).not.toHaveBeenCalled();
  });

  it('pressing / outside inputs still focuses search', () => {
    press(document.body, '/');
    expect(handlers.focusSearch).toHaveBeenCalledTimes(1);
  });

  it('Escape still fires from inside an input', () => {
    const input = document.createElement('input');
    document.body.appendChild(input);
    press(input, 'Escape');
    expect(handlers.escape).toHaveBeenCalledTimes(1);
  });

  it('leaves native select navigation and type-ahead to the control', () => {
    const select = document.createElement('select');
    document.body.appendChild(select);
    press(select, 'c');
    press(select, '/');
    expect(handlers.compose).not.toHaveBeenCalled();
    expect(handlers.focusSearch).not.toHaveBeenCalled();
  });

  it('does not repeat a key already handled by a focused control', () => {
    const control = document.createElement('button');
    document.body.appendChild(control);
    control.addEventListener('keydown', event => event.preventDefault());
    control.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', bubbles: true, cancelable: true }));
    expect(handlers.compose).not.toHaveBeenCalled();
  });

  it('plain letter shortcuts stay blocked while typing', () => {
    const input = document.createElement('input');
    document.body.appendChild(input);
    press(input, 'c');
    expect(handlers.compose).not.toHaveBeenCalled();
  });
});

// A locked window is the whole point of a focus session. Compose behind the
// overlay would open a window nobody can see, under a dialog that traps Tab.
describe('useKeyboardShortcuts — undo (Cmd+Z, Ctrl+Z off a Mac)', () => {
  let handlers;
  const platform = Object.getOwnPropertyDescriptor(Navigator.prototype, 'platform');
  const onPlatform = (value) => Object.defineProperty(navigator, 'platform', { value, configurable: true });
  const pressUndo = (target, mod) => target.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'z', bubbles: true, cancelable: true, metaKey: mod === 'meta', ctrlKey: mod === 'ctrl',
  }));

  beforeEach(() => {
    useSettingsStore.setState({ keyboardShortcuts: { ...DEFAULT_SHORTCUTS }, keyboardShortcutsEnabled: true });
    handlers = { undo: vi.fn() };
    renderHook(() => useKeyboardShortcuts(handlers));
  });

  afterEach(() => {
    cleanup();
    document.body.innerHTML = '';
    delete navigator.platform;
    if (platform) Object.defineProperty(Navigator.prototype, 'platform', platform);
  });

  it('Cmd+Z on the list undoes', () => {
    onPlatform('MacIntel');
    pressUndo(document.body, 'meta');
    expect(handlers.undo).toHaveBeenCalledTimes(1);
  });

  it('Ctrl+Z undoes on Windows and Linux, where there is no Cmd', () => {
    onPlatform('Win32');
    pressUndo(document.body, 'ctrl');
    onPlatform('Linux x86_64');
    pressUndo(document.body, 'ctrl');
    expect(handlers.undo).toHaveBeenCalledTimes(2);
  });

  it('Ctrl+Z on a Mac is not Cmd+Z', () => {
    onPlatform('MacIntel');
    pressUndo(document.body, 'ctrl');
    expect(handlers.undo).not.toHaveBeenCalled();
  });

  it('leaves the text undo of an input, a textarea and a contenteditable (the compose editor) alone', () => {
    onPlatform('Win32');
    const input = document.createElement('input');
    const area = document.createElement('textarea');
    const editor = document.createElement('div');
    editor.contentEditable = 'true';
    Object.defineProperty(editor, 'isContentEditable', { value: true });
    document.body.append(input, area, editor);
    for (const el of [input, area, editor]) {
      pressUndo(el, 'meta');
      pressUndo(el, 'ctrl');
    }
    expect(handlers.undo).not.toHaveBeenCalled();
  });
});

describe('useKeyboardShortcuts — focus lock', () => {
  let handlers;

  beforeEach(() => {
    useSettingsStore.setState({
      keyboardShortcuts: { ...DEFAULT_SHORTCUTS },
      keyboardShortcutsEnabled: true,
    });
    handlers = { compose: vi.fn() };
  });

  afterEach(() => {
    useFocusStore.setState({ endsAt: null });
    cleanup();
    document.body.innerHTML = '';
  });

  it('stands every app shortcut down while the app is locked', () => {
    useFocusStore.setState({ endsAt: Date.now() + 60_000 });
    renderHook(() => useKeyboardShortcuts(handlers));
    press(document.body, 'c');
    expect(handlers.compose).not.toHaveBeenCalled();
  });

  it('hands them back when the session ends', () => {
    useFocusStore.setState({ endsAt: null });
    renderHook(() => useKeyboardShortcuts(handlers));
    press(document.body, 'c');
    expect(handlers.compose).toHaveBeenCalledTimes(1);
  });
});

describe('workspace shortcut boundaries', () => {
  afterEach(cleanup);
  it('suppresses background mail actions while preserving explicitly allowed global actions', () => {
    useSettingsStore.setState({keyboardShortcuts:{...DEFAULT_SHORTCUTS},keyboardShortcutsEnabled:true});useFocusStore.setState({endsAt:null});
    const handlers={compose:vi.fn(),escape:vi.fn(),delete:vi.fn(),nextEmail:vi.fn(),goToInbox:vi.fn()};
    const {rerender}=renderHook(({allowedActions})=>useKeyboardShortcuts(handlers,{allowedActions}),{initialProps:{allowedActions:['compose','escape']}});
    for(const key of ['#','j','g','i','c','Escape'])press(document.body,key);
    expect(handlers.delete).not.toHaveBeenCalled();expect(handlers.nextEmail).not.toHaveBeenCalled();expect(handlers.goToInbox).not.toHaveBeenCalled();
    expect(handlers.compose).toHaveBeenCalledOnce();expect(handlers.escape).toHaveBeenCalledOnce();
    rerender({allowedActions:null});press(document.body,'j');expect(handlers.nextEmail).toHaveBeenCalledOnce();
  });
});

describe('a shortcut recorded in Settings', () => {
  afterEach(cleanup);
  // Settings saves the key names in English; the hook spelled them "Strg" and "Umschalt" in German.
  it('works in a language that names the keys otherwise', async () => {
    const { setLocale } = await import('../../i18n/index.js');
    await setLocale('de');
    try {
      expect(eventToKeyString(new KeyboardEvent('keydown', { key: 'ArrowUp', ctrlKey: true, shiftKey: true }))).toBe('Ctrl+Shift+ArrowUp');
    } finally { await setLocale('en'); }
  });
});

describe('privacy shortcut', () => {
  it('matches Cmd+Shift+P as the hook encodes it', () => {
    const e = new KeyboardEvent('keydown', { key: 'P', metaKey: true, shiftKey: true });
    expect(DEFAULT_SHORTCUTS.togglePrivacyMode).toBe(eventToKeyString(e));
  });
  it('collides with no other default binding', () => {
    const same = Object.entries(DEFAULT_SHORTCUTS).filter(([, k]) => k === DEFAULT_SHORTCUTS.togglePrivacyMode);
    expect(same).toHaveLength(1);
  });
});

// "a" with the focus on the composer's frame, not in a field, opened Reply All
// over the draft; "e" and "#" would have archived and deleted the mail behind.
describe('useKeyboardShortcuts over a compose window, a dialog or a sheet', () => {
  const MAIL = { archive: 'e', replyAll: 'a', delete: '#', compose: 'c', nextEmail: 'j', goToInbox: 'g i' };
  let handlers;
  beforeEach(() => {
    useSettingsStore.setState({ keyboardShortcuts: { ...DEFAULT_SHORTCUTS }, keyboardShortcutsEnabled: true });
    handlers = Object.fromEntries([...Object.keys(MAIL), 'escape', 'showShortcuts'].map((name) => [name, vi.fn()]));
    renderHook(() => useKeyboardShortcuts(handlers));
  });
  afterEach(() => { cleanup(); document.body.innerHTML = ''; });
  const pressAll = (target) => {
    for (const keys of Object.values(MAIL)) for (const key of keys.split(' ')) press(target, key);
    press(target, '?');
    press(target, 'Escape');
  };
  const ran = () => Object.keys(handlers).filter((name) => handlers[name].mock.calls.length);

  for (const [name, html] of Object.entries({
    'the compose window': '<div class="compose-window" role="dialog" aria-modal="true"><button>B</button></div>',
    'a confirmation': '<div role="alertdialog"><button>B</button></div>',
    'a React Aria sheet': '<div data-rac=""><section role="dialog"><button>B</button></section></div>',
  })) {
    it(`${name} keeps every key off the mail behind it, whatever has the focus`, () => {
      document.body.innerHTML = html;
      pressAll(document.querySelector('button'));
      pressAll(document.body);
      expect(ran().sort()).toEqual(['escape', 'showShortcuts']);
    });
  }

  // The undo notice after a star is an alertdialog that says it is not modal.
  it('a notice does not', () => {
    document.body.innerHTML = '<div data-rac="" role="alertdialog" aria-modal="false"><button>Undo</button></div>';
    pressAll(document.body);
    expect(ran()).toEqual(Object.keys(handlers));
  });

  it('a closed or minimized one does not', () => {
    document.body.innerHTML = '<div inert=""><div role="dialog" aria-modal="true"></div></div><div aria-hidden="true"><div role="dialog" aria-modal="true"></div></div><aside role="dialog" aria-label="A hover card"></aside><div data-keep-dock>Draft</div>';
    pressAll(document.body);
    expect(ran()).toEqual(Object.keys(handlers));
  });
});
