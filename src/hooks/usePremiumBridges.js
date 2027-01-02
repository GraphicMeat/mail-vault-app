import { useEffect } from 'react';
import { watchStorePremium, watchWebsitePlan } from './storePremium';
import { announceActivation, startActivationBridge } from '../services/billingActivation';
import { refreshAddressSignIn } from '../services/workflows/billingSeat';

/** What can turn Premium on or off from outside the app's screens. Runs with the subscribe screen too. */
export function usePremiumBridges() {
  // A 2.25.0 address sign-in stays signed in through its device seat (billingSeat.js); once
  // per launch, so its Premium also ends when the plan does.
  useEffect(() => { void refreshAddressSignIn().catch(() => {}); }, []);

  // A website plan can end, or this computer be removed from it.
  useEffect(() => watchWebsitePlan(), []);

  // Premium from the Mac App Store (no other build has one).
  useEffect(() => {
    let stop = null;
    let active = true;
    import('@tauri-apps/api/event').then(({ listen }) => {
      if (active) stop = watchStorePremium({ listen });
    }).catch(() => {}); // not in Tauri
    return () => { active = false; stop?.(); };
  }, []);

  // mailvault://activate links from the website's web checkout: spend the token, sign in.
  useEffect(() => {
    let stop = null;
    let active = true;
    Promise.all([
      import('@tauri-apps/api/core'),
      import('@tauri-apps/api/event'),
    ]).then(([{ invoke }, { listen }]) => {
      const bridge = startActivationBridge({ invoke, listen, onResult: announceActivation });
      if (!active) bridge.stop();
      else stop = bridge.stop;
    }).catch(() => {}); // not in Tauri
    return () => { active = false; if (stop) stop(); };
  }, []);
}
