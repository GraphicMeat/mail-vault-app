import { useEffect, useRef } from 'react';
import { signinWait } from '../services/billingApi';

const ASK_MS = 4000;
const LIFETIME_MS = 10 * 60_000; // the mail's

/** While a sign-in mail is on its way: `onCustomer(id)`, once, when its button was pressed for this
 *  device, on whatever device the mail was opened. `refs`: the live requests, null when none waits. */
export function useSigninWait(refs, onCustomer) {
  const done = useRef(onCustomer);
  done.current = onCustomer;
  const key = refs?.join() ?? '';
  useEffect(() => {
    if (!key) return undefined;
    const until = Date.now() + LIFETIME_MS;
    let gone = false;
    let asking = false;
    const ask = async () => {
      if (gone || asking || document.hidden) return;
      if (Date.now() > until) { stop(); return; }
      asking = true;
      // No answer: asked again in a moment.
      const customer = await signinWait(key.split(',')).catch(() => null);
      asking = false;
      if (gone || !customer) return;
      stop();
      done.current(customer);
    };
    const timer = setInterval(ask, ASK_MS);
    // Back from the mail app: at once.
    document.addEventListener('visibilitychange', ask);
    const stop = () => { gone = true; clearInterval(timer); document.removeEventListener('visibilitychange', ask); };
    return stop;
  }, [key]);
}
