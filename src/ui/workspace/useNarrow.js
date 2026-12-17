import { useSyncExternalStore } from 'react';
const query = '(max-width: 600px)';
// Without matchMedia (a test's jsdom) the screen counts as wide.
const media = () => (typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(query) : null);
function subscribe(listener) {
  const list = media();
  if (!list?.addEventListener) return () => {};
  list.addEventListener('change', listener);
  return () => list.removeEventListener('change', listener);
}

export function useNarrow() {
  return useSyncExternalStore(subscribe, () => !!media()?.matches);
}
