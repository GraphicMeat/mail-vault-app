// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { create } from 'zustand';

vi.mock('lucide-react', () => {
  const icon = (name) => props => React.createElement('span', { 'data-icon': name, ...props });
  return new Proxy({}, { get: (_t, name) => typeof name === 'symbol' || name === 'then' ? undefined : icon(String(name)), has: () => true });
});
vi.mock('../../../i18n/index.js', () => ({
  t: key => key,
  // The reorder list renders in the desktop view context (DesktopViewEnv), which asks the language.
  getLocale: () => 'en',
  useT: () => (key, vars) => (vars ? `${key}:${JSON.stringify(vars)}` : key),
}));

let useViewStoreMock;
let useSettingsStoreMock;
const MAX_FREE_VIEWS = 3;
vi.mock('../../../stores/viewStore', async () => ({
  // The cap is the real one (utils/viewLimit.js): which views count is the point.
  ...(await vi.importActual('../../../utils/viewLimit.js')),
  useViewStore: Object.assign(selector => useViewStoreMock(selector), {
    getState: () => useViewStoreMock.getState(),
    setState: (...args) => useViewStoreMock.setState(...args),
  }),
  viewLabel: (view, translate) => view.name || translate(`views.builtin.${view.builtin}`),
  MAX_FREE_VIEWS,
}));
vi.mock('../../../stores/settingsStore', () => ({
  useSettingsStore: Object.assign(selector => useSettingsStoreMock(selector), {
    getState: () => useSettingsStoreMock.getState(),
  }),
  hasPremiumAccess: profile => !!profile?.premium,
}));
vi.mock('../../PremiumFeaturesLink', () => ({
  PremiumFeaturesLink: () => React.createElement('span', { 'data-testid': 'premium-features-link' }),
}));
vi.mock('../../ViewEditor', () => ({
  ViewEditor: ({ view, isNew }) => React.createElement('div', { 'data-testid': `view-editor-${view.id}`, 'data-new': String(!!isNew) }),
}));

const { ViewsSettings } = await import('../ViewsSettings');
const { useUnsavedStore } = await import('../../../stores/unsavedStore');

const STARRED = { id: 'builtin-starred', name: '', icon: 'star', position: 0, builtin: 'starred', def: {} };
const MINE = { id: 'v1', name: 'Receipts', icon: 'tag', position: 1, builtin: null, def: {} };
const THIRD = { id: 'v2', name: 'Clients', icon: 'tag', position: 2, builtin: null, def: {} };

const setViews = views => useViewStoreMock.setState({ views });

beforeEach(() => {
  useUnsavedStore.setState({ guard: null, pending: null, busy: false });
  useViewStoreMock = create((set, get) => ({
    views: [STARRED, MINE],
    pendingNew: false,
    loadViews: vi.fn(async () => get().views),
    // The real one refuses at the cap; the component must ask rather than
    // decide for itself.
    createView: vi.fn(async (view, premium) => (!premium && get().views.filter(saved => !saved.builtin).length >= MAX_FREE_VIEWS
      ? { ok: false, reason: 'limit' }
      : (set({ views: [...get().views, view] }), { ok: true, view }))),
    reorderViews: vi.fn(async ids => set({ views: ids.map(id => get().views.find(view => view.id === id)) })),
  }));
  useSettingsStoreMock = create(() => ({ billingProfile: { premium: false } }));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('the Views settings page', () => {
  /// The page asks for the list without awaiting it, so a daemon that cannot
  /// answer must not leak an unhandled rejection (vitest fails the run on one).
  it('keeps the views it has when the list cannot be loaded', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    useViewStoreMock.setState({ loadViews: vi.fn(async () => { throw new Error('Tauri invoke not available'); }) });
    render(<ViewsSettings />);
    await waitFor(() => expect(warn).toHaveBeenCalled());
    expect(screen.getByTestId('views-row-v1')).toBeTruthy();
  });

  it('moves views from a drag handle and saves the new order', async () => {
    setViews([STARRED, MINE, THIRD]);
    vi.stubGlobal('PointerEvent', class extends MouseEvent {
      constructor(type, options = {}) {
        super(type, options);
        this.pointerId = options.pointerId ?? 1;
        this.isPrimary = options.isPrimary ?? true;
      }
    });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function () {
      const index = this.matches('li') ? [...this.parentElement.children].indexOf(this) : 0;
      return { left: 0, right: 260, top: index * 60, bottom: this.matches('li') ? (index + 1) * 60 : 180, width: 260, height: this.matches('li') ? 60 : 180 };
    });
    render(<ViewsSettings />);
    const handle = screen.getByRole('button', { name: 'views.reorder:{"name":"Receipts"}' });
    fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientX: 20, clientY: 90 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 20, clientY: 170 });
    fireEvent.pointerUp(handle, { pointerId: 1, clientX: 20, clientY: 170 });
    await waitFor(() => expect(useViewStoreMock.getState().reorderViews).toHaveBeenCalledWith(['builtin-starred', 'v2', 'v1']));
  });
  it('lists every view, starters by their translated name', () => {
    render(<ViewsSettings />);
    expect(screen.getByText('views.builtin.starred')).toBeTruthy();
    expect(screen.getByText('Receipts')).toBeTruthy();
  });

  it('opens the builder for the view that was picked', () => {
    render(<ViewsSettings />);
    fireEvent.click(screen.getByTestId('views-row-v1'));
    expect(screen.getByTestId('view-editor-v1').dataset.new).toBe('false');
  });

  it('makes a view and opens its builder', async () => {
    render(<ViewsSettings />);
    fireEvent.click(screen.getByTestId('views-new'));
    await screen.findByTestId('views-list');
    const made = useViewStoreMock.getState().createView.mock.calls[0][0];
    expect(made.builtin).toBeNull();
    expect(made.id).toBeTruthy();
    // A fresh view opens with its name field empty, not "New view" to delete.
    expect((await screen.findByTestId(`view-editor-${made.id}`)).dataset.new).toBe('true');
  });

  /// Only the views you made count; the starters come free.
  it('stops at three views you made on a free plan and says so', () => {
    setViews([STARRED, MINE, THIRD, { ...THIRD, id: 'v3', name: 'Bills' }]);
    render(<ViewsSettings />);
    expect(screen.getByTestId('views-new').disabled).toBe(true);
    expect(screen.getByTestId('views-limit').textContent).toBe('views.limit:{"used":3,"max":3}');
  });

  it('does not count the starters toward the free plan', () => {
    setViews([STARRED, MINE, THIRD]);
    render(<ViewsSettings />);
    expect(screen.getByTestId('views-new').disabled).toBe(false);
    expect(screen.getByTestId('views-limit').textContent).toBe('views.limit:{"used":2,"max":3}');
  });

  it('caps nothing on a paid plan', () => {
    setViews([STARRED, MINE, THIRD]);
    useSettingsStoreMock.setState({ billingProfile: { premium: true } });
    render(<ViewsSettings />);
    expect(screen.getByTestId('views-new').disabled).toBe(false);
    expect(screen.queryByTestId('views-limit')).toBeNull();
  });

  it('offers the way to a paid plan rather than a dead end', () => {
    const onUpgrade = vi.fn();
    render(<ViewsSettings onUpgrade={onUpgrade} />);
    fireEvent.click(screen.getByTestId('views-upgrade'));
    expect(onUpgrade).toHaveBeenCalled();
  });

  /// The cap used to be a muted 12px sentence with the upgrade as a link at
  /// its tail. It reads as a card now: the cap at body size, then a real
  /// button and the shared "everything in Premium" link, as other upsells do.
  it('states the free cap in a card with its own upgrade button', () => {
    render(<ViewsSettings onUpgrade={vi.fn()} />);
    const card = screen.getByTestId('views-upsell');
    const limit = within(card).getByTestId('views-limit');
    const upgrade = within(card).getByTestId('views-upgrade');
    expect(limit.textContent).toContain('views.limit');
    expect(limit.className).not.toContain('text-xs');
    expect(limit.className).not.toContain('text-mail-text-muted');
    expect(limit.contains(upgrade)).toBe(false);
    expect(upgrade.tagName).toBe('BUTTON');
    expect(upgrade.textContent).toBe('views.upgrade');
    expect(upgrade.className).toContain('bg-mail-accent-fill');
    expect(within(card).getByTestId('premium-features-link')).toBeTruthy();
  });

  it('shows no upsell at all on a paid plan', () => {
    useSettingsStoreMock.setState({ billingProfile: { premium: true } });
    render(<ViewsSettings onUpgrade={vi.fn()} />);
    expect(screen.queryByTestId('views-upsell')).toBeNull();
    expect(screen.queryByTestId('views-upgrade')).toBeNull();
    expect(screen.queryByTestId('premium-features-link')).toBeNull();
  });

  /// Settings is a window of its own, so the sidebar's + leaves its intent in
  /// the store rather than passing a prop that cannot cross.
  it('makes the view the sidebar asked for, once', async () => {
    useViewStoreMock.setState({ pendingNew: true });
    render(<ViewsSettings />);
    await screen.findByTestId('views-list');
    expect(useViewStoreMock.getState().createView).toHaveBeenCalledTimes(1);
    expect(useViewStoreMock.getState().pendingNew).toBe(false);
  });

  /// An open builder with edits: picking another view waits for the answer.
  it('takes a new view that was never saved with it when the page closes', async () => {
    const deleteView = vi.fn(async id => useViewStoreMock.setState({ views: useViewStoreMock.getState().views.filter(view => view.id !== id) }));
    useViewStoreMock.setState({ deleteView });
    const page = render(<ViewsSettings />);
    fireEvent.click(screen.getByTestId('views-new'));
    await waitFor(() => expect(useViewStoreMock.getState().views).toHaveLength(3));
    page.unmount();
    await waitFor(() => expect(deleteView).toHaveBeenCalledTimes(1));
    expect(useViewStoreMock.getState().views).toEqual([STARRED, MINE]);
  });

  it('asks before leaving a builder with unsaved changes', async () => {
    setViews([STARRED, MINE, THIRD]);
    render(<ViewsSettings />);
    fireEvent.click(screen.getByTestId('views-row-v1'));
    useUnsavedStore.getState().setGuard({ changes: ['views.name'], save: vi.fn(async () => true), discard: vi.fn(async () => {}) });
    fireEvent.click(screen.getByTestId('views-row-v2'));
    expect(screen.getByTestId('view-editor-v1')).toBeTruthy();
    expect(useUnsavedStore.getState().pending).toBeTruthy();
    await useUnsavedStore.getState().answer('discard');
    await screen.findByTestId('view-editor-v2');
    expect(screen.queryByTestId('view-editor-v1')).toBeNull();
  });
});
