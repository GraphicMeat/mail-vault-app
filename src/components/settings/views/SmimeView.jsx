// Settings > Privacy & security > Encryption, the S/MIME half: the user's certificates (read,
// sign) and other people's (encrypt to them), listed, added from a file and removed.
//
// `identities`, `contacts`: `[{fingerprint, name, emails, issuer, notAfter}]`; `issuers`: the ones
// the user trusts for a mail domain, `[{fingerprint, name, domain}]`; `prefs`: `{hideSubject,
// checkWithdrawn}`; `pickedName`: the
// chosen .p12, waiting for `password` and `onImport()`; `fileInputs`: the hidden pickers.
import React from 'react';
import { BadgeCheck, Trash2 } from 'lucide-react';
import { SettingRow } from '../../ui/SettingRow';
import { Button } from '../../ui/Button';
import { ToggleSwitch } from '../../ui/ToggleSwitch';
import { useT, useViewEnv } from './viewContext';

function CertList({ certs, testId, empty, busy, onRemove }) {
  const t = useT();
  const { locale } = useViewEnv();
  if (!certs.length) return <p className="text-xs text-mail-text-muted">{empty}</p>;
  return (
    <ul className="space-y-2">
      {certs.map(cert => {
        const expired = cert.notAfter * 1000 < Date.now();
        return (
          <li key={cert.fingerprint} data-testid={testId}
            className="flex items-start justify-between gap-3 rounded-lg border border-mail-border bg-mail-surface p-3">
            <div className="min-w-0 break-words">
              <div className="text-sm text-mail-text">{cert.name || cert.emails[0]}</div>
              <div className="text-xs text-mail-text-muted">{cert.emails.join(', ')}</div>
              <div className="text-xs text-mail-text-muted">{t('smime.issuedBy', { issuer: cert.issuer })}</div>
              <div className={`text-xs ${expired ? 'text-mail-danger' : 'text-mail-text-muted'}`}>
                {t(expired ? 'smime.expired' : 'smime.validUntil', { date: new Date(cert.notAfter * 1000).toLocaleDateString(locale) })}
              </div>
            </div>
            <Button variant="ghost" size="sm" icon aria-label={t('smime.remove')} title={t('smime.remove')} disabled={busy}
              onClick={() => onRemove(cert.fingerprint)}>
              <Trash2 size={16} />
            </Button>
          </li>
        );
      })}
    </ul>
  );
}

export function SmimeView({ identities, contacts, issuers = [], prefs = {}, onPrefs, pickedName, password, onPassword, busy, error, onChoose, onImport, onRemove, onAddContact, onRemoveContact, onDistrust, fileInputs = null }) {
  const t = useT();
  return (
    <section className="settings-section space-y-5" data-testid="smime-settings">
      <h4 className="flex items-center gap-2 font-semibold text-mail-text">
        <BadgeCheck size={18} className="text-mail-accent-text" />{t('smime.title')}
      </h4>
      <p className="text-xs text-mail-text-muted">{t('smime.intro')}</p>
      {fileInputs}

      <div>
        <div className="text-sm font-medium text-mail-text mb-2">{t('smime.yours')}</div>
        <CertList certs={identities} testId="smime-identity-row" empty={t('smime.noneYours')} busy={busy} onRemove={onRemove} />
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="secondary" size="sm" onClick={onChoose}>{t('smime.choose')}</Button>
        {pickedName && <span className="text-xs text-mail-text break-all">{pickedName}</span>}
      </div>
      {pickedName && <>
        <SettingRow label={t('smime.password')} description={t('smime.passwordHelp')}>
          <input type="password" value={password} onChange={e => onPassword(e.target.value)} autoComplete="off" className="settings-input" />
        </SettingRow>
        <Button variant="primary" size="sm" onClick={onImport} disabled={busy} loading={busy}>{t('smime.import')}</Button>
      </>}

      <div>
        <div className="text-sm font-medium text-mail-text mb-1">{t('smime.others')}</div>
        <p className="text-xs text-mail-text-muted mb-2">{t('smime.othersHelp')}</p>
        <CertList certs={contacts} testId="smime-contact-row" empty={t('smime.noneOthers')} busy={busy} onRemove={onRemoveContact} />
      </div>
      <Button variant="secondary" size="sm" onClick={onAddContact} disabled={busy}>{t('smime.addOther')}</Button>

      {issuers.length > 0 && (
        <div>
          <div className="text-sm font-medium text-mail-text mb-2">{t('smime.trustedIssuers')}</div>
          <ul className="space-y-2">
            {issuers.map(issuer => (
              <li key={issuer.fingerprint + issuer.domain} data-testid="smime-issuer-row"
                className="flex items-start justify-between gap-3 rounded-lg border border-mail-border bg-mail-surface p-3">
                <div className="min-w-0 break-words">
                  <div className="text-sm text-mail-text">{issuer.name}</div>
                  <div className="text-xs text-mail-text-muted">{t('smime.trustedFor', { domain: issuer.domain })}</div>
                </div>
                <Button variant="ghost" size="sm" icon aria-label={t('smime.stopTrusting')} title={t('smime.stopTrusting')} disabled={busy}
                  onClick={() => onDistrust(issuer)}>
                  <Trash2 size={16} />
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {[['hideSubject', 'smime.hideSubject', 'smime.hideSubjectHint'], ['checkWithdrawn', 'smime.checkWithdrawn', 'smime.checkWithdrawnHint']].map(([key, label, hint]) => (
        <div key={key} className="flex items-center justify-between gap-4">
          <div>
            <div className="text-sm font-medium text-mail-text">{t(label)}</div>
            <div className="text-xs text-mail-text-muted mt-0.5">{t(hint)}</div>
          </div>
          <ToggleSwitch label={t(label)} active={!!prefs[key]} disabled={busy} testId={`smime-${key}`}
            onClick={() => onPrefs({ hideSubject: !!prefs.hideSubject, checkWithdrawn: !!prefs.checkWithdrawn, [key]: !prefs[key] })} />
        </div>
      ))}
      {error && <p className="text-xs text-mail-danger" role="alert">{error}</p>}
    </section>
  );
}
