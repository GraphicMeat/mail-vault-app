import { useEffect, useState, useSyncExternalStore } from 'react';
import { getStatus, subscribe } from '../../services/keychainSession';
import { useKeychainGateStore } from '../../stores/keychainGateStore';

// The door takes 490 ms to open. Hold the final pose before revealing the app.
const OPENING_DISPLAY_MS = 840;

export function useStartupKeychain({ enabled, settingsHydrated, quickLoadDone }) {
  const status = useSyncExternalStore(subscribe, getStatus);
  const blocked = useKeychainGateStore(state => state.blocked);
  const [wasBlocked, setWasBlocked] = useState(blocked);
  const [finished, setFinished] = useState(false);

  const waiting = !settingsHydrated || blocked || status === 'requesting'
    || (status === 'idle' && !quickLoadDone);
  const unlocked = status === 'granted' || wasBlocked;

  useEffect(() => {
    if (enabled && !finished && blocked) setWasBlocked(true);
  }, [enabled, finished, blocked]);

  useEffect(() => {
    if (!enabled || finished || waiting) return;
    if (!unlocked) {
      setFinished(true);
      return;
    }

    const timer = setTimeout(() => setFinished(true), OPENING_DISPLAY_MS);
    return () => clearTimeout(timer);
  }, [enabled, finished, waiting, unlocked]);

  if (!enabled || finished) return null;
  if (waiting) return 'unlocking';
  return unlocked ? 'unlocked' : null;
}
