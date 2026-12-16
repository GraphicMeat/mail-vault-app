// The picture each account shows on desktop: the user's own pick (settingsStore `accountImages`),
// else its Gravatar while "Load account pictures from Gravatar" is on (daemon `gravatar`, which
// keeps answers a week; never for an account signed in with Google: accountPictures.js), else
// none (the initial on its colour). Privacy mode shows no picture at all: a photo names its owner
// as plainly as an address. A Gravatar answer is never written into the own pick.
import { useMemo } from 'react';
import { useSettingsStore } from '../stores/settingsStore';
import { isAccountImage } from '../utils/accountAvatar';
import { usePrivacyActive } from './usePrivacy';
import { daemonCall } from '../services/daemonClient';
import { createPictureLookups, gravatarAllowed, usePictureLookups } from '../utils/accountPictures';

// Network Activity shows the lookup as the account it is for.
const gravatars = createPictureLookups(email => daemonCall('gravatar', { email, accountEmail: email }).then(r => r?.image || null));

export function _resetGravatarLookups() { gravatars.reset(); }

const NONE = Object.freeze({});

/** `{ [accountId]: data URL }` for `accounts` (`{ id, email }`); an account without one is absent. */
export function useAccountImages(accounts) {
  const own = useSettingsStore(s => s.accountImages);
  const gravatar = useSettingsStore(s => s.gravatarEnabled !== false);
  const masked = usePrivacyActive();
  const list = accounts || [];
  const version = usePictureLookups(gravatars, gravatar && !masked ? list.filter(gravatarAllowed).map(a => a.email) : []);
  return useMemo(() => {
    if (masked) return NONE;
    const out = {};
    for (const account of list) {
      if (!account?.id) continue;
      const mine = own?.[account.id];
      const image = isAccountImage(mine) ? mine : gravatar && gravatarAllowed(account) ? gravatars.get(account.email) : null;
      if (image) out[account.id] = image;
    }
    return out;
    // `version`: an answer arrived.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [masked, own, gravatar, version, list.map(a => `${a?.id}\n${a?.email}\n${gravatarAllowed(a)}`).join('\t')]);
}

/** The picture `account` shows, or null. */
export function useAccountImage(account) {
  const images = useAccountImages(account ? [account] : []);
  return (account && images[account.id]) || null;
}
