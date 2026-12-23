import { useCallback, useEffect, useReducer, useRef } from 'react';
import { useUnsavedStore } from '../stores/unsavedStore';

const INITIAL_STATE = { status: 'closed', request: null, nextId: 1 };

function transition(state, action) {
  switch (action.type) {
    case 'open': {
      // A generic Settings button resumes the current session. A destination
      // is a new navigation request, including repeated links to the same page.
      if (!action.tab && state.request) return { ...state, status: 'open' };
      return {
        status: 'open',
        nextId: state.nextId + 1,
        request: {
          id: state.nextId,
          tab: action.tab || null,
          accountId: action.accountId || null,
          section: action.section || null,
          // The setting to land on, as a search result does (SettingsPage `initialLabelKey`).
          labelKey: action.labelKey || null,
          // A lesson's link to an Advanced page: Advanced for this visit only (SettingsPage
          // `initialSessionAdvanced`). The next request, or a reopened Settings, has none.
          sessionAdvanced: !!action.sessionAdvanced,
          // The page was reached from the list of settings, so Back leads there (useSettingsDetour).
          fromList: !!action.fromList,
        },
      };
    }
    case 'minimize':
      return state.status === 'open' ? { ...state, status: 'minimized' } : state;
    case 'close':
      return { ...state, status: 'closed', request: null };
    default:
      return state;
  }
}

/// A way out that would take the open page with it asks first when an editor there holds edits.
const leave = action => useUnsavedStore.getState().leave(action);

/** Owns Settings visibility separately from the lifetime of its form state. */
export function useSettingsWindow() {
  const [state, dispatch] = useReducer(transition, INITIAL_STATE);
  const openSettings = useCallback(({ tab, accountId, section, labelKey, sessionAdvanced, fromList } = {}) => {
    const open = () => dispatch({ type: 'open', tab, accountId, section, labelKey, sessionAdvanced, fromList });
    if (tab) leave(open);
    else open();
  }, []);
  const closeSettings = useCallback(() => leave(() => dispatch({ type: 'close' })), []);
  const minimizeSettings = useCallback(() => dispatch({ type: 'minimize' }), []);

  return {
    status: state.status,
    request: state.request,
    isMounted: state.status !== 'closed',
    isOpen: state.status === 'open',
    isMinimized: state.status === 'minimized',
    openSettings,
    closeSettings,
    minimizeSettings,
  };
}

/**
 * A window opened from a Settings page takes Settings' place, and gives it back when it closes.
 * `leaveSettingsFor(to, show)` is the page's button (`to`: the page to come back to; the page says
 * whether the list of settings led to it), `backFrom(show)`
 * the window's close, `stayOut()` for when it finished (an account was added): nothing to go back to.
 */
export function useSettingsDetour({ openSettings, closeSettings }) {
  const back = useRef(null);
  const leaveSettingsFor = useCallback((to, show) => ({ fromList = false } = {}) => leave(() => {
    closeSettings();
    back.current = { ...to, fromList };
    show(true);
  }), [closeSettings]);
  const stayOut = useCallback(() => { back.current = null; }, []);
  const backFrom = useCallback(show => () => {
    show(false);
    const to = back.current;
    back.current = null;
    if (to) openSettings(to);
  }, [openSettings]);
  return { leaveSettingsFor, backFrom, stayOut };
}

/**
 * Queues `fn` to run once Settings, opened in the same event, closes again.
 * Minimizing keeps it mounted and so does not count as closing.
 */
export function useAfterSettingsClose(isMounted) {
  const pending = useRef(null);
  useEffect(() => {
    if (isMounted || !pending.current) return;
    const fn = pending.current;
    pending.current = null;
    fn();
  }, [isMounted]);
  return useCallback((fn) => { pending.current = fn; }, []);
}
