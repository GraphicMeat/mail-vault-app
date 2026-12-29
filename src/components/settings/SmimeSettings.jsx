import React, { useEffect, useRef, useState } from 'react';
import { smimeDistrustIssuer, smimeImportContact, smimeImportIdentity, smimeList, smimeRemoveContact, smimeRemoveIdentity, smimeSetPrefs } from '../../services/smime';
import { tErr, useT } from '../../i18n/index.js';
import { smimeError } from '../../utils/smimeErrors.js';
import { SmimeView } from './views/SmimeView';

async function readFile(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

/**
 * Settings > Encryption, S/MIME: the user's certificates (with their keys, in
 * the keychain) and other people's. A picked file is read here, in the app: the
 * daemon never opens a user-chosen path.
 */
export function SmimeSettings() {
  const t = useT();
  const [certs, setCerts] = useState({ identities: [], contacts: [], issuers: [], prefs: {} });
  const [picked, setPicked] = useState(null);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const ownRef = useRef(null);
  const contactRef = useRef(null);

  const run = async (call) => {
    setBusy(true);
    setError(null);
    try {
      const reply = await call();
      setCerts({ identities: reply?.identities || [], contacts: reply?.contacts || [], issuers: reply?.issuers || [], prefs: reply?.prefs || {} });
      return true;
    } catch (e) {
      console.error('[smime] certificate call failed:', e);
      setError(t('smime.failed', { err: smimeError(e?.message ?? e) ? tErr(e) : t('errors.pgpGeneric') }));
      return false;
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => { run(smimeList); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const choose = async (e, then) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) then({ name: file.name, file: await readFile(file) });
  };
  const importOwn = async () => {
    if (await run(() => smimeImportIdentity(picked.file, password))) {
      setPicked(null);
      setPassword('');
    }
  };

  return (
    <SmimeView {...certs} pickedName={picked?.name} password={password} onPassword={setPassword} busy={busy} error={error}
      onChoose={() => ownRef.current?.click()} onImport={importOwn} onRemove={fp => run(() => smimeRemoveIdentity(fp))}
      onAddContact={() => contactRef.current?.click()} onRemoveContact={fp => run(() => smimeRemoveContact(fp))}
      onDistrust={issuer => run(() => smimeDistrustIssuer(issuer.fingerprint, issuer.domain))}
      onPrefs={prefs => run(() => smimeSetPrefs(prefs))}
      fileInputs={<>
        <input ref={ownRef} type="file" accept=".p12,.pfx" className="hidden" data-testid="smime-file-input"
          onChange={e => choose(e, setPicked)} />
        <input ref={contactRef} type="file" accept=".cer,.crt,.der,.pem,.p7b,.p7c" className="hidden" data-testid="smime-contact-input"
          onChange={e => choose(e, ({ file }) => run(() => smimeImportContact(file)))} />
      </>} />
  );
}
