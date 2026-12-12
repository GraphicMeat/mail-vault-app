import React, { useState } from 'react';
import { UploadCloud, Loader2 } from 'lucide-react';
import { useMailStore } from '../../stores/mailStore';
import { canPutBack, putBackTargets } from '../../stores/slices/putBack';
import { putBackOnServer } from '../../services/workflows/messageMutations';
import { useT, tErr } from '../../i18n/index.js';

/**
 * The reader's custody band offers "Put back on server" over a vault copy whose
 * server copy is gone (stores/slices/putBack.js). The daemon does the work; the band
 * turns once the reload brings the custody the daemon wrote. A refusal says why.
 */
export function CustodyPutBack({ email }) {
  const t = useT();
  const offered = useMailStore(state => canPutBack(email, state));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  if (!offered) return null;
  const putBack = async () => {
    setBusy(true);
    setError(null);
    try {
      await putBackOnServer(putBackTargets([email], useMailStore.getState()));
    } catch (e) {
      setError(tErr(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <span className="ml-auto flex items-center gap-2 flex-shrink-0">
      {error && <span role="alert" className="text-mail-text-on-tint truncate">{error}</span>}
      <button
        type="button"
        data-testid="custody-put-back"
        onClick={putBack}
        disabled={busy}
        className="flex items-center gap-1 rounded px-2 py-0.5 font-medium text-mail-text hover:bg-mail-hover disabled:opacity-60"
      >
        {busy ? <Loader2 size={12} className="animate-spin" aria-hidden="true" /> : <UploadCloud size={12} aria-hidden="true" />}
        {t('rowMenu.putBackServer')}
      </button>
    </span>
  );
}
