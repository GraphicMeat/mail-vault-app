import React from 'react';
import { BadgeCheck, HelpCircle, Lock, AlertTriangle } from 'lucide-react';
import { useT } from '../../i18n/index.js';

// `email.pgp` and `email.smime` are set by the daemon's read
// (src-daemon/src/handlers/pgp.rs, `render`). `pgp` and `smime.encrypted`:
// 'decrypted' when the body came from decryption, 'locked' when the message is
// encrypted and no imported key opens it. `smime.signature`: `{state, reason,
// name, email, issuer}`, null for unsigned mail. Shared by the reader, the
// thread view and the chat view so all mark protected mail the same way.

export const isLockedMail = email => email?.pgp === 'locked' || email?.smime?.encrypted === 'locked';

const REASON = { issuer: 'smime.signedUnknownIssuer', expired: 'smime.signedExpired', address: 'smime.signedOther', unsupported: 'smime.signedUnsupported' };

function signatureLine({ state, reason }) {
  if (state === 'valid') return [BadgeCheck, 'smime.signedBy', 'text-mail-success'];
  if (state === 'invalid') return [AlertTriangle, reason === 'changed' ? 'smime.signatureChanged' : 'smime.signatureDamaged', 'text-mail-danger'];
  return [HelpCircle, REASON[reason] ?? 'smime.signedUnsupported', 'text-mail-text-muted'];
}

export function ProtectionBadge({ email }) {
  const t = useT();
  const decrypted = email?.pgp === 'decrypted' ? 'pgp.decryptedBadge' : email?.smime?.encrypted === 'decrypted' ? 'smime.decryptedBadge' : null;
  const signature = email?.smime?.signature;
  if (!decrypted && !signature) return null;
  const [Icon, key, tone] = signature ? signatureLine(signature) : [];
  const vars = signature && { name: signature.name || signature.email, email: signature.email, issuer: signature.issuer };
  return (
    <div className="mb-2 space-y-1">
      {decrypted && (
        <div data-testid={email.pgp ? 'pgp-decrypted' : 'smime-decrypted'} className="flex items-center gap-1.5 text-xs text-mail-text-muted">
          <Lock size={12} className="shrink-0" aria-hidden="true" />{t(decrypted)}
        </div>
      )}
      {signature && (
        <div data-testid="smime-signature" data-state={signature.state} className={`flex items-center gap-1.5 text-xs ${tone}`}
          title={signature.issuer ? t('smime.issuedBy', { issuer: signature.issuer }) : undefined}>
          <Icon size={12} className="shrink-0" aria-hidden="true" />{t(key, vars)}
        </div>
      )}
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
