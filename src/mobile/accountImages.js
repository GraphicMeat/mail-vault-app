// The picture each account shows on the phone, desktop's useAccountImages (src/hooks/) over the
// engine: the account's own pick (`image` on `mobile.accounts.list`, set in Settings > the
// account > Advanced), else its Gravatar while `gravatarEnabled` is on (never for a Google sign-in: accountPictures.js) (`mobile.gravatar.get`,
// kept a week by the engine), else none (the initial on its colour). Privacy mode shows no
// picture at all. A Gravatar answer is never written into the own pick.
import { useMemo } from 'react';
import { daemonCall } from './transport.js';
import { useMobileStore } from './store.js';
import { usePrivacyOn } from './privacy.jsx';
import { isAccountImage } from '../utils/accountAvatar.js';
import { createPictureLookups, gravatarAllowed, usePictureLookups } from '../utils/accountPictures.js';

const accountIdOf = (address) => (useMobileStore.getState().accounts || [])
  .find((a) => String(a?.email || '').trim().toLowerCase() === address)?.id;

const gravatars = createPictureLookups((address) => {
  const accountId = accountIdOf(address);
  return accountId ? daemonCall('mobile.gravatar.get', { accountId }).then((r) => r?.image || null) : Promise.resolve(null);
});

export function _resetGravatars() { gravatars.reset(); }

const NONE = Object.freeze({});

/** `{ [accountId]: data URL }` for `accounts` (the engine's); an account without one is absent. */
export function useAccountImages(accounts) {
  const gravatar = useMobileStore((s) => s.prefs?.gravatarEnabled !== false);
  const masked = usePrivacyOn();
  const list = accounts || [];
  const version = usePictureLookups(gravatars, gravatar && !masked ? list.filter(gravatarAllowed).map((a) => a.email) : []);
  const key = list.map((a) => `${a?.id}\n${a?.email}\n${a?.image ? `${a.image.length}:${a.image.slice(-48)}` : ''}\n${gravatarAllowed(a)}`).join('\t');
  return useMemo(() => {
    if (masked) return NONE;
    const out = {};
    for (const account of list) {
      if (!account?.id) continue;
      const image = isAccountImage(account.image) ? account.image : gravatar && gravatarAllowed(account) ? gravatars.get(account.email) : null;
      if (image) out[account.id] = image;
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [masked, gravatar, version, key]);
}

/** The picture `account` shows, or null. */
export function useAccountImage(account) {
  const images = useAccountImages(account ? [account] : []);
  return (account && images[account.id]) || null;
}
