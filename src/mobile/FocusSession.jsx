// Desktop's Focus timer and lock (FocusTimerButton, FocusLock, focusStore) on the phone. The
// engine keeps the session (`mobile.focus.*`, focus.rs): a restart comes back covered, and the
// background run holds new-mail notifications until it ends. The page only counts down.
//
// - `FocusSheet`: desktop's start dialog as a sheet: presets, a custom length (1 to 480 minutes),
//   the scene, and the hint that Start covers the app. Starting is Premium (the paywall otherwise);
//   a running session is not, and a lapse never unlocks it.
// - `FocusLock`: the lock over the whole app, no Back, no close: the countdown, when it ends, and
//   Unlock early, which asks first. With a scene, desktop's pixel-art diorama runs behind it
//   (components/focus/FocusScene.jsx, loaded only then); 'none', or no WebGL, is the plain lock.
//   A natural finish says so in a toast; an early unlock gets desktop's note.
import React, { Suspense, lazy, useEffect, useState } from 'react';
import { create } from 'zustand';
import { Timer } from 'lucide-react';
import { daemonCall } from './transport.js';
import { useMobileStore } from './store.js';
import { openPaywall, usePremium } from './premium.js';
import { formatTime } from './format.js';
import { useT } from './i18n.js';
import Sheet from './Sheet.jsx';
import { useBackLayer } from './backStack.js';
import { Button } from '../components/ui/Button.jsx';

const FocusScene = lazy(() => import('../components/focus/FocusScene.jsx').then((m) => ({ default: m.FocusScene })));

const PRESETS = [15, 25, 45, 60];
const MAX_MIN = 480;
const SCENES = [
  { id: 'countryside', labelKey: 'focus.sceneCountryside' },
  { id: 'sea', labelKey: 'focus.sceneSea' },
  { id: 'town', labelKey: 'focus.sceneTown' },
  { id: 'none', labelKey: 'focus.sceneNone' },
];
const WITH_SCENE = ['countryside', 'sea', 'town'];

let ticker = null;

export const useFocus = create((set, get) => ({
  endsAt: null,
  durationMin: 25,
  scene: 'countryside',
  now: Date.now(),
  /** The engine's answer in place, and the one-second clock while a session runs. */
  apply(s) {
    if (!s) return;
    set({ endsAt: s.endsAt ?? null, durationMin: s.durationMin || 25, scene: s.scene || 'countryside', now: Date.now() });
    get().tick();
  },
  tick() {
    if (ticker || !get().endsAt) return;
    ticker = setInterval(() => {
      const { endsAt, durationMin } = get();
      const now = Date.now();
      if (!endsAt) { clearInterval(ticker); ticker = null; return; }
      if (now >= endsAt) {
        clearInterval(ticker);
        ticker = null;
        set({ endsAt: null, now });
        useMobileStore.setState({ notice: { id: now, key: 'focus.doneBody', params: { count: durationMin } } });
        return;
      }
      set({ now });
    }, 1000);
  },
  async load() {
    try { get().apply(await daemonCall('mobile.focus.get', {})); } catch { /* no engine: no lock */ }
  },
  async start(minutes, scene) {
    get().apply(await daemonCall('mobile.focus.start', { minutes, scene }));
  },
  async stop() {
    const answer = await daemonCall('mobile.focus.stop', {}).catch(() => null);
    set({ endsAt: null, ...(answer ? { durationMin: answer.durationMin } : {}) });
  },
}));

/** mm:ss, seconds rounded up (desktop's formatRemaining): a running session never shows 00:00. */
export function formatRemaining(ms) {
  const total = Math.ceil(Math.max(0, ms) / 1000);
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

/** Desktop's start dialog. */
export function FocusSheet({ onClose }) {
  const t = useT();
  const premium = usePremium();
  const [draft, setDraft] = useState(() => String(useFocus.getState().durationMin));
  const [scene, setScene] = useState(() => useFocus.getState().scene);
  const [busy, setBusy] = useState(false);
  const minutes = /^\d+$/.test(draft) ? Number(draft) : NaN;
  const valid = Number.isInteger(minutes) && minutes >= 1 && minutes <= MAX_MIN;
  const start = async () => {
    setBusy(true);
    try {
      await useFocus.getState().start(minutes, scene);
      onClose();
    } catch (err) {
      if (err?.code === 'PREMIUM_REQUIRED') { onClose(); openPaywall('focus'); }
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet kind="sheet" label={t('focus.title')} onClose={onClose}>
      <div className="mv-focus__sheet" data-mv-focus-sheet>
        <div className="mv-sheet__grip" aria-hidden="true" />
        <h2 className="mv-sheet__title"><Timer size={18} aria-hidden="true" /> {t('focus.title')}</h2>
        {!premium ? (
          <>
            <p className="mv-focus__lead">{t('focus.upsell')}</p>
            <Button variant="primary" size="touch" fullWidth onClick={() => { onClose(); openPaywall('focus'); }}>{t('common.upgrade')}</Button>
          </>
        ) : (
          <>
            <div className="mv-focus__chips" role="radiogroup" aria-label={t('focus.title')}>
              {PRESETS.map((n) => (
                <button key={n} type="button" role="radio" aria-checked={n === minutes} className="mv-focus__chip" onClick={() => setDraft(String(n))}>
                  {t('focus.min', { n })}
                </button>
              ))}
            </div>
            <label className="mv-focus__custom">
              <span>{t('focus.custom')}</span>
              <input type="number" min={1} max={MAX_MIN} step={1} inputMode="numeric" value={draft} onChange={(e) => setDraft(e.target.value)} />
              <span>{t('focus.minutesUnit')}</span>
            </label>
            <p className="mv-focus__label">{t('focus.scene')}</p>
            <div className="mv-focus__chips" role="radiogroup" aria-label={t('focus.scene')}>
              {SCENES.map(({ id, labelKey }) => (
                <button key={id} type="button" role="radio" aria-checked={id === scene} className="mv-focus__chip" onClick={() => setScene(id)}>
                  {t(labelKey)}
                </button>
              ))}
            </div>
            <p className="mv-focus__hint">{t('focus.startHint')}</p>
            <Button variant="primary" size="touch" fullWidth disabled={!valid || busy} onClick={start}>{t('bulk.ops.start')}</Button>
          </>
        )}
      </div>
    </Sheet>
  );
}

/** The lock over the whole app while a session runs (App.jsx renders it last). */
export function FocusLock() {
  const t = useT();
  const endsAt = useFocus((s) => s.endsAt);
  const now = useFocus((s) => s.now);
  const durationMin = useFocus((s) => s.durationMin);
  const scene = useFocus((s) => s.scene);
  const prefs = useMobileStore((s) => s.prefs);
  const [confirming, setConfirming] = useState(false);
  const [early, setEarly] = useState(null);
  const [sceneFailed, setSceneFailed] = useState(false);
  const textRef = React.useRef(null);
  useEffect(() => { if (!endsAt) { setConfirming(false); setSceneFailed(false); } }, [endsAt]);
  // No way out by Back: the lock takes it (the confirm step steps back to the countdown).
  useBackLayer(Boolean(endsAt), () => setConfirming(false));
  const remaining = formatRemaining((endsAt || 0) - now);
  const unlock = async () => {
    const note = { count: durationMin, time: remaining };
    setConfirming(false);
    await useFocus.getState().stop();
    setEarly(note);
  };
  if (!endsAt) {
    return early ? (
      <Sheet kind="sheet" label={t('focus.earlyTitle')} onClose={() => setEarly(null)}>
        <div className="mv-focus__sheet" role="alertdialog" aria-label={t('focus.earlyTitle')}>
          <div className="mv-sheet__grip" aria-hidden="true" />
          <h2 className="mv-sheet__title">{t('focus.earlyTitle')}</h2>
          <p className="mv-focus__lead">{t('focus.earlyBody', early)}</p>
          <Button variant="primary" size="touch" fullWidth onClick={() => setEarly(null)}>{t('focus.earlyDismiss')}</Button>
        </div>
      </Sheet>
    ) : null;
  }
  const withScene = WITH_SCENE.includes(scene) && !sceneFailed;
  return (
    <div className={withScene ? 'mv-focus mv-focus--scene' : 'mv-focus'} role="dialog" aria-modal="true" aria-label={t('focus.lockedTitle')} data-mv-focus-lock>
      {withScene && (
        <Suspense fallback={null}>
          <FocusScene scene={scene} startedAt={endsAt - durationMin * 60_000} endsAt={endsAt} textRef={textRef} onUnavailable={() => setSceneFailed(true)} />
        </Suspense>
      )}
      {confirming ? (
        <div className="mv-focus__confirm">
          <h2>{t('focus.confirmTitle')}</h2>
          <p>{t('focus.confirmBody', { count: durationMin, time: remaining })}</p>
          <div className="mv-focus__actions">
            <Button variant="secondary" size="touch" onClick={() => setConfirming(false)}>{t('focus.keepGoing')}</Button>
            <Button variant="primary" size="touch" onClick={unlock}>{t('focus.unlockAnyway')}</Button>
          </div>
        </div>
      ) : (
        <div ref={textRef} className={withScene ? 'focus-scene-text mv-focus__text' : 'mv-focus__text'}>
          {!withScene && <Timer size={40} aria-hidden="true" className="mv-focus__icon" />}
          <h1>{t('focus.lockedTitle')}</h1>
          <p className="mv-focus__time" role="timer">{remaining}</p>
          <p className="mv-focus__sub">{t('focus.backAt', { time: formatTime(new Date(endsAt), prefs) })}</p>
          <button type="button" className="mv-focus__link" onClick={() => setConfirming(true)}>{t('focus.unlockEarly')}</button>
        </div>
      )}
    </div>
  );
}
