import { useSyncExternalStore } from 'react';

const media = () => window.matchMedia?.('(max-width: 600px)');
// A phone on its side (not a tablet): short, so it keeps the phone's navigation.
const phoneLandscape = () => document.documentElement.dataset.shell === 'mobile'
  && !!window.matchMedia?.('(orientation: landscape) and (max-height: 500px)')?.matches;
const compact = () => !!media()?.matches || document.documentElement.hasAttribute('data-fold') || phoneLandscape();
const listeners = new Set();
let query;
let folds;

// Keep the CSS pane visibility and React navigation on the same breakpoint.
// duo.js updates the root first, including on folds above 600px; a change of its `data-fold`
// alone (the device model arriving) is observed too.
function update() {
  document.documentElement.toggleAttribute('data-compact-workspace', compact());
  listeners.forEach(listener => listener());
}

function subscribe(listener) {
  if (!listeners.size) {
    query = media();
    update();
    query?.addEventListener?.('change', update);
    window.addEventListener('resize', update);
    // The fold attribute can change with no resize: the device model answers after the first
    // render (a launch from a notification), and without this an open foldable stays wide.
    folds = new MutationObserver(update);
    folds.observe(document.documentElement, { attributes: true, attributeFilter: ['data-fold'] });
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      query?.removeEventListener?.('change', update);
      window.removeEventListener('resize', update);
      folds?.disconnect();
    }
  };
}

export function useNarrow() {
  return useSyncExternalStore(subscribe, compact);
}

// An open foldable, or a large phone on its side, keeps compact navigation but has room for a
// persistent reader.
const foldSplit = () => document.documentElement.dataset.fold === 'open'
  || (phoneLandscape() && window.innerWidth >= 700);
export function useFoldSplit() {
  return useSyncExternalStore(subscribe, foldSplit);
}

// A model can arrive after the initial render without changing the viewport.
const foldable = () => document.documentElement.hasAttribute('data-fold');
export function useFoldable() {
  return useSyncExternalStore(subscribe, foldable);
}
