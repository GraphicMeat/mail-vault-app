import React, { useEffect, useState } from 'react';
import { FileSignature, Lock } from 'lucide-react';
import { useT } from '../../i18n/index.js';
import { Button } from '../ui/Button';
import { useSendState } from './useSendState';
import { smimeCheck } from '../../services/smime';
import { splitRecipients } from '../../utils/emailParser';

/**
 * This message's S/MIME choice, whether to offer it, and why it cannot go out
 * as asked (`smimeProblem`, in the user's words, or null). An answer to
 * encrypted mail quotes it, so it starts encrypted too. Asked again when the
 * sender or a recipient changes; recipients matter only while Encrypt is on.
 */
export function useSmime({ initialData, replyTo, from, to, cc, bcc, invalidate }) {
  const t = useT();
  const [smime, setSmime] = useSendState(() => initialData?._smime
    || { sign: false, encrypt: replyTo?.smime?.encrypted === 'decrypted' }, invalidate);
  const [offer, setOffer] = useState(null);
  const recipients = smime.encrypt ? splitRecipients([to, cc].filter(Boolean).join(',')).join(',') : '';
  useEffect(() => {
    let live = true;
    // Typing an address asks once it rests.
    const timer = setTimeout(async () => {
      let reply = null;
      try { reply = await smimeCheck(from || '', splitRecipients(recipients)); } catch { /* nothing to offer */ }
      if (live) setOffer(reply ?? null);
    }, recipients ? 300 : 0);
    return () => { live = false; clearTimeout(timer); };
  }, [from, recipients]);

  let problem = null;
  if (offer && ((smime.sign && !offer.canSign) || (smime.encrypt && !offer.canEncrypt))) problem = t('errors.smimeNoIdentity');
  else if (smime.encrypt && bcc?.trim()) problem = t('errors.smimeBcc');
  else if (smime.encrypt && offer?.missing?.length) problem = t('errors.smimeNoCert', { who: offer.missing.join(', ') });
  return { smime, setSmime, smimeProblem: problem, smimeOffered: !!(offer?.canSign || offer?.canEncrypt || smime.sign || smime.encrypt) };
}

/** Compose's Sign and Encrypt, there once a certificate for the sender's address is imported. */
export function SmimeToggles({ smime, onChange, disabled }) {
  const t = useT();
  return [['sign', FileSignature], ['encrypt', Lock]].map(([what, Icon]) => {
    const on = smime[what];
    return (
      <Button key={what} variant="ghost" icon size="md" type="button" disabled={disabled}
        data-testid={`compose-smime-${what}`}
        aria-pressed={on} aria-label={t(`compose.smime.${what}`)} title={t(`compose.smime.${what}Hint`)}
        onClick={() => onChange({ ...smime, [what]: !on })}
        className={`hover:bg-mail-border ${on ? 'bg-mail-accent/15' : ''}`}
      >
        <Icon size={18} className={on ? 'text-mail-accent-text' : 'text-mail-text-muted'} />
      </Button>
    );
  });
}
