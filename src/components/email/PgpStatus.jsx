import React, { useEffect, useState } from 'react';
import { BadgeCheck, HelpCircle, Lock, AlertTriangle } from 'lucide-react';
import { getLocale, useT } from '../../i18n/index.js';
import { ConfirmDialog } from '../ConfirmDialog';
import { smimeTrustIssuer, smimeWithdrawn } from '../../services/smime';

// `email.pgp` and `email.smime` are set by the daemon's read
// (src-daemon/src/handlers/pgp.rs, `render`). `pgp` and `smime.encrypted`:
// 'decrypted' when the body came from decryption, 'locked' when the message is
// encrypted and no imported key opens it. `smime.signature`: `{state, reason,
// name, email, issuer, trust, chain}`, null for unsigned mail; `chain` is what
// the withdrawn check needs; `trust` (reason `issuer`
// only) is the issuer the user can choose to trust. Shared by the reader, the
// thread view and the chat view so all mark protected mail the same way.

export const isLockedMail = email => email?.pgp === 'locked' || email?.smime?.encrypted === 'locked';

const REASON = { issuer: 'smime.signedUnknownIssuer', expired: 'smime.signedExpired', address: 'smime.signedOther', unsupported: 'smime.signedUnsupported' };

function signatureLine({ state, reason }) {
  if (state === 'valid') return [BadgeCheck, 'smime.signedBy', 'text-mail-success'];
  if (state === 'invalid') return [AlertTriangle, reason === 'changed' ? 'smime.signatureChanged' : 'smime.signatureDamaged', 'text-mail-danger'];
  return [HelpCircle, REASON[reason] ?? 'smime.signedUnsupported', 'text-mail-text-muted'];
}

/** Trusting an issuer: named with its fingerprint and what it will count for, then confirmed. */
function TrustIssuer({ trust, onTrusted }) {
  const t = useT();
  const [state, setState] = useState(null); // 'open' | 'busy' | 'failed'
  const confirm = async () => {
    setState('busy');
    try {
      await smimeTrustIssuer(trust);
      onTrusted();
    } catch (e) {
      console.error('[smime] issuer not trusted:', e);
      setState('failed');
    }
  };
  return (
    <>
      <button type="button" onClick={() => setState('open')} className="text-mail-accent-text hover:underline">{t('smime.trustIssuer')}</button>
      <ConfirmDialog isOpen={!!state} portal onClose={() => setState(null)} onConfirm={confirm} loading={state === 'busy'}
        title={t('smime.trustTitle', { name: trust.name })} confirmLabel={t('smime.trust')} cancelLabel={t('common.cancel')}
        description={<>
          {t('smime.trustBody', { domain: trust.domain })}
          <span className="block mt-2 font-mono text-xs break-words">{trust.fingerprint.match(/.{1,4}/g)?.join(' ')}</span>
          {state === 'failed' && <span role="alert" className="block mt-2 text-mail-danger">{t('smime.failed', { err: t('errors.pgpGeneric') })}</span>}
        </>} />
    </>
  );
}

/** Asks the issuer, if the user turned that on, whether a certificate behind a valid signature was
 *  withdrawn. After the mail shows: the answer can take a download. `chain`: null asks nothing. */
function useWithdrawn(chain) {
  const [answer, setAnswer] = useState(null);
  useEffect(() => {
    setAnswer(null);
    if (!chain?.length) return undefined;
    let on = true;
    smimeWithdrawn(chain).then(a => { if (on) setAnswer(a); }, e => {
      console.error('[smime] withdrawn check failed:', e);
      if (on) setAnswer({ state: 'unknown' });
    });
    return () => { on = false; };
  }, [chain]);
  return answer;
}

export function ProtectionBadge({ email }) {
  const t = useT();
  const decrypted = email?.pgp === 'decrypted' ? 'pgp.decryptedBadge' : email?.smime?.encrypted === 'decrypted' ? 'smime.decryptedBadge' : null;
  const checked = email?.smime?.signature;
  // The mail on screen was checked before its issuer was trusted.
  const [trusted, setTrusted] = useState(null);
  const signature = checked && trusted === checked ? { ...checked, state: 'valid', reason: null, trust: null } : checked;
  const withdrawn = useWithdrawn(signature?.state === 'valid' ? signature.chain : null);
  if (!decrypted && !signature) return null;
  const [Icon, key, tone] = !signature ? [] : withdrawn?.state === 'withdrawn' ? [AlertTriangle, 'smime.signedBy', 'text-mail-danger'] : signatureLine(signature);
  const vars = signature && { name: signature.name || signature.email, email: signature.email, issuer: signature.issuer };
  return (
    <div className="mb-2 space-y-1">
      {decrypted && (
        <div data-testid={email.pgp ? 'pgp-decrypted' : 'smime-decrypted'} className="flex items-center gap-1.5 text-xs text-mail-text-muted">
          <Lock size={12} className="shrink-0" aria-hidden="true" />{t(decrypted)}
        </div>
      )}
      {signature && (
        <div data-testid="smime-signature" data-state={signature.state} className={`flex flex-wrap items-center gap-x-1.5 text-xs ${tone}`}
          title={signature.issuer ? t('smime.issuedBy', { issuer: signature.issuer }) : undefined}>
          <span className="flex items-center gap-1.5"><Icon size={12} className="shrink-0" aria-hidden="true" />{t(key, vars)}</span>
          {signature.trust && <TrustIssuer trust={signature.trust} onTrusted={() => setTrusted(checked)} />}
        </div>
      )}
      {withdrawn?.state === 'withdrawn' && (
        <div data-testid="smime-withdrawn" role="alert" className="text-xs text-mail-danger">
          {t('smime.withdrawn', { date: new Date(withdrawn.at * 1000).toLocaleDateString(getLocale()) })}
        </div>
      )}
      {withdrawn?.state === 'unknown' && <div data-testid="smime-withdrawn-unknown" className="text-xs text-mail-text-muted">{t('smime.withdrawnUnknown')}</div>}
    </div>
  );
}

/** Shown in place of the body: ciphertext is never useful to read. */
export function LockedNotice({ email }) {
  const t = useT();
  const pgp = email?.pgp === 'locked';
  return (
    <div data-testid={pgp ? 'pgp-locked' : 'smime-locked'}
      className="rounded-lg p-6 flex flex-col items-center text-center gap-3 border border-mail-border bg-mail-surface">
      <Lock size={28} className="text-mail-text-muted" aria-hidden="true" />
      <div>
        <p className="text-sm font-medium text-mail-text">{t('pgp.lockedTitle')}</p>
        <p className="text-xs text-mail-text-muted mt-1 max-w-md">{t(pgp ? 'pgp.lockedHint' : 'smime.lockedHint')}</p>
      </div>
    </div>
  );
}
