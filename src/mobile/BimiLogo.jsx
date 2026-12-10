// Desktop's BIMI sender logo (src/components/email/BimiLogo.jsx) beside the sender in the phone
// viewer. Asked of the engine (`mobile.bimi.logo`, bimi.rs) only for a message that carries
// Authentication-Results (the body's `authenticationResults`); the engine decides, with no lookup
// unless the message passed DMARC for this From domain. Answers are kept for the session by domain
// AND verdict (a logo is never handed to a message that did not pass), "no logo" too; a failed
// call is dropped. Only an SVG data URI is drawn, and an <img> never runs an SVG's scripts.
import React, { useEffect, useState } from 'react';
import { daemonCall } from './transport.js';
import { useT } from './i18n.js';

const lookups = new Map();

export function _resetBimi() { lookups.clear(); }

export default function BimiLogo({ accountId, address, auth, size = 20 }) {
  const t = useT();
  const domain = String(address || '').split('@')[1]?.trim().toLowerCase() || '';
  const verdict = typeof auth === 'string' ? auth : '';
  const [logo, setLogo] = useState(null);
  useEffect(() => {
    setLogo(null);
    if (!domain || !verdict) return undefined;
    let live = true;
    const key = `${domain}\n${verdict}`;
    if (!lookups.has(key)) {
      lookups.set(key, daemonCall('mobile.bimi.logo', { accountId, domain, authenticationResults: verdict })
        .then((r) => r?.logo || null, () => { lookups.delete(key); return null; }));
    }
    lookups.get(key).then((found) => { if (live) setLogo(found); });
    return () => { live = false; };
  }, [accountId, domain, verdict]);
  if (!logo || !logo.startsWith('data:image/svg+xml;base64,')) return null;
  return <img className="mv-bimi" data-mv-bimi src={logo} alt={t('bimi.logoAlt', { domain })} width={size} height={size} />;
}
