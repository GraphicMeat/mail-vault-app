import { useSyncExternalStore } from 'react';

const media = () => window.matchMedia?.('(max-width: 600px)');
// A phone on its side (not a tablet): short, so it keeps the phone's navigation.
const phoneLandscape = () => document.documentElement.dataset.shell === 'mobile'
  && !!window.matchMedia?.('(orientation: landscape) and (max-height: 500px)')?.matches;
const compact = () => !!media()?.matches || document.documentElement.classList.contains('mv-duo') || phoneLandscape();
const listeners = new Set();
let query;

// Keep the CSS pane visibility and React navigation on the same breakpoint.
// watchDuo updates the root first, including on folds above 600px.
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
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      query?.removeEventListener?.('change', update);
      window.removeEventListener('resize', update);
    }
  };
}

export function useNarrow() {
  return useSyncExternalStore(subscribe, compact);
}

// An open Duo, or a large phone on its side, keeps compact navigation but has room for a
// persistent reader.
const duoSplit = () => document.documentElement.classList.contains('mv-duo-open')
  || (phoneLandscape() && window.innerWidth >= 700);
export function useDuoSplit() {
  return useSyncExternalStore(subscribe, duoSplit);
}
