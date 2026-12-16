// Account pictures looked up by address (Gravatar, through the daemon or the phone engine), kept
// for the session: a list or sidebar that remounts asks once per address. An answer, picture or
// none, is kept; a failed call is not an answer and is asked again on the next mount. Both apps
// build one of these over their own call (src/hooks/useAccountImages.js, src/mobile/accountImages.js).
import { useEffect, useSyncExternalStore } from 'react';

const keyOf = address => String(address || '').trim().toLowerCase();

/** A lookup cache over `call(address) -> Promise<data URL | null>`. */
export function createPictureLookups(call) {
  const answers = new Map();
  const pending = new Set();
  const listeners = new Set();
  let version = 0;
  const notify = () => {
    version += 1;
    for (const listener of listeners) listener();
  };
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    version: () => version,
    /** The picture found for `address`, null while unknown or when it has none. */
    get: address => answers.get(keyOf(address)) || null,
    request(address) {
      const key = keyOf(address);
      if (!key.includes('@') || answers.has(key) || pending.has(key)) return;
      pending.add(key);
      Promise.resolve()
        .then(() => call(key))
        .then(found => {
          answers.set(key, typeof found === 'string' && /^data:image\/(png|jpeg|webp|gif);base64,/i.test(found) ? found : null);
        }, () => { /* failed: not an answer */ })
        .finally(() => {
          pending.delete(key);
          notify();
        });
    },
    reset() {
      answers.clear();
      pending.clear();
      notify();
    },
  };
}

/**
 * Asks `lookups` for every address in `addresses` (none while the list is empty) and re-renders
 * when an answer arrives. Returns the cache's version, for a memo over the answers.
 */
export function usePictureLookups(lookups, addresses) {
  const version = useSyncExternalStore(lookups.subscribe, lookups.version, lookups.version);
  const joined = addresses.map(keyOf).filter(Boolean).sort().join('\n');
  useEffect(() => {
    if (!joined) return;
    for (const address of joined.split('\n')) lookups.request(address);
  }, [lookups, joined]);
  return version;
}

/**
 * Whether `account`'s address may be looked up on Gravatar. Not for an account signed in with
 * Google: its address is Google user data, which leaves the device only on the user's own action
 * (website/privacy.html, Google User Data). Desktop names it `authType` + `oauth2Provider`, the
 * phone `oauth` + `provider`.
 */
export function gravatarAllowed(account) {
  const text = value => (typeof value === 'string' ? value : '').trim().toLowerCase();
  const desktopGoogle = text(account?.authType) === 'oauth2' && text(account?.oauth2Provider) === 'google';
  const phoneGoogle = account?.oauth === true && text(account?.provider) === 'google';
  return !!account?.email && !desktopGoogle && !phoneGoogle;
}
