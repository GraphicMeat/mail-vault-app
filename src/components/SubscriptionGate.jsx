// The builds an app store sells (storeLocks) open only with a subscription or its free trial: without
// one the app is not mounted at all, and the subscribe screen stands in its place.
import React, { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Loader } from 'lucide-react';
import { hasPremiumAccess, useSettingsStore } from '../stores/settingsStore';
import { storeLocks } from '../utils/buildFlags';
import { checkPremium } from '../hooks/storePremium';
import { usePremiumBridges } from '../hooks/usePremiumBridges';
import { hasAppWindows } from '../hooks/useDetachedSettings';
import { ChunkErrorBoundary } from './ChunkErrorBoundary';
import { useT } from '../i18n/index.js';

const SubscribeScreen = lazy(() => import('./billing/SubscribeScreen').then((m) => ({ default: m.SubscribeScreen })));
/** The first check holds the subscribe screen back at most this long. */
const CHECK_MS = 8000;

export function SubscriptionGate({ children }) {
  const t = useT();
  const locks = storeLocks();
  usePremiumBridges();
  const hydrated = useSyncExternalStore(useSettingsStore.persist.onFinishHydration, useSettingsStore.persist.hasHydrated);
  const open = useSettingsStore((s) => hasPremiumAccess(s.billingProfile));
  // A plan that renewed while the app was closed reads as over until the store has answered.
  const [checked, setChecked] = useState(false);
  const opened = useRef(false);

  useEffect(() => {
    if (!locks || !hydrated) return;
    const cap = setTimeout(() => setChecked(true), CHECK_MS);
    void checkPremium().catch(() => {}).finally(() => setChecked(true));
    return () => clearTimeout(cap);
  }, [locks, hydrated]);

  const locked = locks && hydrated && !open;
  useEffect(() => {
    if (!locks || !hydrated) return;
    if (open && !opened.current) opened.current = true;
    // The app was open before the plan ended: its stores and listeners start over with it.
    else if (open) window.location.reload();
    else if (opened.current) void closeOtherWindows();
  }, [locks, hydrated, open]);

  if (!locks || (hydrated && open)) return children;
  return (
    <div className="subscribe-page" data-testid="subscription-gate">
      {!locked || !checked ? (
        <p className="m-auto text-mail-text-muted" role="status" aria-label={t('gate.checking')} data-testid="subscription-checking">
          <Loader size={22} className="animate-spin" />
        </p>
      ) : (
        <ChunkErrorBoundary name={t('common.premium')}><Suspense fallback={null}><SubscribeScreen /></Suspense></ChunkErrorBoundary>
      )}
    </div>
  );
}

/** Settings, a letter or a message in a window of its own close with the app. */
async function closeOtherWindows() {
  if (!hasAppWindows()) return;
  try {
    const { getAllWebviewWindows } = await import('@tauri-apps/api/webviewWindow');
    for (const win of await getAllWebviewWindows()) if (win.label !== 'main') void win.close().catch(() => {});
  } catch { /* no windows to ask */ }
}
