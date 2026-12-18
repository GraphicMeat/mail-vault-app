import { useSyncExternalStore } from 'react';

const media = () => window.matchMedia?.('(max-width: 600px)');
// A phone on its side (not a tablet): short, so it keeps the phone's navigation.
const phoneLandscape = () => document.documentElement.dataset.shell === 'mobile'
  && !!window.matchMedia?.('(orientation: landscape) and (max-height: 500px)')?.matches;
const compact = () => !!media()?.matches || document.documentElement.classList.contains('mv-duo') || phoneLandscape();
const listeners = new Set();
let query;
let classes;

// Keep the CSS pane visibility and React navigation on the same breakpoint.
// watchDuo updates the root first, including on folds above 600px; a class change alone
// (the device model arriving) is observed too.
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
    // The Duo classes can change with no resize: the device model answers after the first
    // render (a launch from a notification), and without this the open Duo stays wide.
    classes = new MutationObserver(update);
    classes.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      query?.removeEventListener?.('change', update);
      window.removeEventListener('resize', update);
      classes?.disconnect();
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
