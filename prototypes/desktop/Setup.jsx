import React, { useEffect, useState } from 'react';
import { QrCode } from 'lucide-react';
import { demoBackend, flushDemoPersistence } from '../../src/demo/runtime';
import { useT } from '../../src/i18n';
import { MAX_FREE_VIEWS } from '../../src/utils/viewLimit';

const profile = globalThis.__MV_PROFILE__;
const providers = [
  {
    title: 'IMAP and SMTP',
    account: 0,
    detail: 'Incoming mail on port 993. Outgoing mail on port 465. Both use a secure connection.',
  },
  {
    title: 'Fastmail · JMAP',
    account: 4,
    detail:
      'Connect to the JMAP session with a sample API token. You can also use IMAP with an app password.',
  },
  {
    title: 'Gmail · OAuth',
    account: 1,
    detail: 'Review access to read and send mail with the Google sign-in preview.',
    oauth: true,
  },
  {
    title: 'Microsoft 365 · OAuth',
    account: 2,
    detail: 'Choose Microsoft Graph or IMAP for this sign-in.',
    oauth: true,
    microsoft: true,
  },
];

function Action({ children, primary, ...props }) {
  return (
    <button type="button" className={primary ? 'lab-action primary' : 'lab-action'} {...props}>
      {children}
    </button>
  );
}
function Notice({ children }) {
  return children ? (
    <div className="lab-status" role="status">
      {children}
    </div>
  ) : null;
}

// Keep installation in the dedicated first-account workspace. Only the
// fictional account records bundled with this demo can be inserted.
function Install({ samples, go, title }) {
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  async function add() {
    setBusy(true);
    try {
      const { changed } = await demoBackend.invoke('accounts.put', { entries: samples, ifAbsent: true });
      await flushDemoPersistence();
      setStatus(
        changed.length
          ? 'Added ' + changed.length + (changed.length === 1 ? ' account.' : ' accounts.')
          : 'All selected accounts were already connected.',
      );
    } catch {
      setStatus('Could not save this account. Try again.');
    } finally {
      setBusy(false);
    }
  }
  if (profile !== 'empty')
    return (
      <Action primary onClick={() => go('profile=empty&test=setup')}>
        Try the first account profile
      </Action>
    );
  return (
    <>
      <Notice>{status}</Notice>
      {!status || status.startsWith('Could not') ? (
        <Action primary disabled={busy} onClick={add}>
          {busy ? 'Saving…' : title}
        </Action>
      ) : (
        <Action primary onClick={() => go('profile=empty')}>
          Open inbox
        </Action>
      )}
    </>
  );
}

function Connection({ go }) {
  const t = useT();
  const [index, select] = useState(0);
  const [transport, setTransport] = useState('Graph');
  const [step, set] = useState('ready');
  const provider = providers[index];
  const sample = demoBackend.accounts[provider.account];
  const connect = () => set(provider.oauth ? 'authorize' : 'connected');
  return (
    <>
      <label>
        Provider
        <select
          value={index}
          onChange={(event) => {
            select(Number(event.target.value));
            set('ready');
          }}
        >
          {providers.map((item, i) => (
            <option key={item.title} value={i}>
              {item.title}
            </option>
          ))}
        </select>
      </label>
      {provider.microsoft && (
        <label>
          Mail service
          <select
            value={transport}
            onChange={(event) => {
              setTransport(event.target.value);
              set('ready');
            }}
          >
            <option>Graph</option>
            <option>IMAP</option>
          </select>
        </label>
      )}
      <div className="lab-card">
        <strong>{sample.email}</strong>
        <p>{provider.detail}</p>
        <small>Uses sample credentials. Sign-in stays inside this preview.</small>
      </div>
      {step === 'authorize' ? (
        <>
          <Notice>
            {provider.microsoft ? 'Microsoft · ' + transport : 'Google'} requests access to this sample
            mailbox. Allow MailVault to read, organize and send mail?
          </Notice>
          <Action primary onClick={() => set('connected')}>
            Allow access
          </Action>
          <Action onClick={() => set('canceled')}>{t('common.cancel')}</Action>
        </>
      ) : step === 'connected' ? (
        <>
          <Notice>
            Connected to {sample.name}
            {provider.microsoft ? ' using ' + transport : ''}.
          </Notice>
          <Install key={index} samples={[sample]} go={go} title="Add sample account" />
          <Action onClick={() => set('expired')}>Expire credentials</Action>
        </>
      ) : (
        <>
          {step === 'canceled' && <Notice>Sign-in canceled. No account was added.</Notice>}
          {step === 'expired' && (
            <Notice>Sync paused. {t('keychain.vaultStillOpensServerNeedsPassword')}</Notice>
          )}
          <Action primary onClick={connect}>
            {step === 'expired'
              ? 'Reconnect'
              : provider.oauth
                ? t(provider.microsoft ? 'account.signMicrosoftAccount' : 'account.signGoogleAccount')
                : 'Test connection'}
          </Action>
          {index === 1 && (
            <Action
              onClick={() => {
                select(0);
                set('ready');
              }}
            >
              Use IMAP instead
            </Action>
          )}
        </>
      )}
      <Action onClick={() => go('test=permissions')}>Check keychain access</Action>
      <Action onClick={() => go('action=add')}>Open the account form</Action>
    </>
  );
}

function Permissions({ go }) {
  const [state, set] = useState('locked');
  const t = useT();
  return (
    <>
      <div className="lab-card">
        <strong>{state === 'granted' ? 'Access granted' : t('keychainGate.title')}</strong>
        <p>
          {state === 'granted'
            ? 'Mail sync and scheduled sends can resume.'
            : 'MailVault needs access to saved credentials. Sync and scheduled sends are paused. You can still read mail in your vault.'}
        </p>
      </div>
      {state === 'ask' ? (
        <>
          <Notice>Allow this demo to read a fictional password?</Notice>
          <Action primary onClick={() => set('granted')}>
            Allow
          </Action>
          <Action onClick={() => set('denied')}>Deny</Action>
          <Action onClick={() => set('locked')}>{t('common.cancel')}</Action>
        </>
      ) : state === 'granted' ? (
        <>
          <Action primary onClick={() => go('test=setup')}>
            Return to account setup
          </Action>
          <Action onClick={() => set('locked')}>Lock again</Action>
        </>
      ) : (
        <>
          {state === 'denied' && <Notice>Access denied. Retry to see the request again.</Notice>}
          <Action primary onClick={() => set('ask')}>
            {t(state === 'denied' ? 'common.retry' : 'keychainGate.unlock')}
          </Action>
          <Action onClick={() => go('settings=security')}>Open privacy and security</Action>
        </>
      )}
    </>
  );
}

function Transfer({ go }) {
  const t = useT();
  const [ids, pick] = useState([demoBackend.accounts[0].id]);
  const [step, set] = useState('choose');
  const [attempt, renew] = useState(0);
  const code = String(438621 + attempt).slice(-6);
  const samples = demoBackend.accounts.filter((a) => ids.includes(a.id));
  const [receipt, enter] = useState('');
  const start = () => {
    renew((n) => n + 1);
    enter('');
    set('scan');
  };
  useEffect(() => {
    if (!['scan', 'verify'].includes(step)) return;
    const timeout = setTimeout(() => set('expired'), 60000);
    return () => clearTimeout(timeout);
  }, [step]);
  if (step === 'choose')
    return (
      <>
        <p>Choose the accounts to copy to a sample phone. Everything stays in this browser.</p>
        <div className="desk-group">
          {demoBackend.accounts.map(({ id, name }) => (
            <button
              key={id}
              type="button"
              className="desk-row"
              aria-pressed={ids.includes(id)}
              onClick={() => pick(ids.includes(id) ? ids.filter((item) => item !== id) : [...ids, id])}
            >
              <span>{name}</span>
              <span className="desk-value">{ids.includes(id) ? '✓' : ''}</span>
            </button>
          ))}
        </div>
        <Action primary disabled={!ids.length} onClick={start}>
          Create transfer code
        </Action>
      </>
    );
  if (step === 'done')
    return (
      <>
        <Notice>Transfer accepted for {samples.map((a) => a.name).join(', ')}.</Notice>
        {profile === 'empty' ? (
          <Install samples={samples} go={go} title="Add transferred accounts" />
        ) : (
          <Action primary onClick={() => go('profile=empty&test=transfer')}>
            Try importing into the first account profile
          </Action>
        )}
        <Action onClick={() => set('choose')}>Start another transfer</Action>
      </>
    );
  return (
    <>
      {step === 'expired' ? (
        <>
          <Notice>The code expired. Create another to try again.</Notice>
          <Action primary onClick={start}>
            Create another code
          </Action>
        </>
      ) : (
        <>
          <div className="lab-card">
            <QrCode size={48} aria-hidden="true" />
            <strong>Sample phone · {code}</strong>
            <p>
              {step === 'scan'
                ? 'Simulate scanning a QR code with the receiving phone. The request expires after one minute.'
                : 'Confirm the six digits on the sending device.'}
            </p>
          </div>
          {step === 'scan' ? (
            <Action primary onClick={() => set('verify')}>
              Simulate QR scan
            </Action>
          ) : (
            <>
              <label>
                Confirmation code
                <input
                  type="text"
                  autoComplete="off"
                  inputMode="numeric"
                  maxLength={6}
                  value={receipt}
                  onChange={(e) => enter(e.target.value.replace(/\D/g, ''))}
                />
              </label>
              {receipt.length === 6 && receipt !== code && (
                <Notice>Codes do not match. Check both screens.</Notice>
              )}
              <Action primary disabled={receipt !== code} onClick={() => set('done')}>
                Confirm transfer
              </Action>
            </>
          )}
          <Action onClick={() => set('expired')}>Expire code</Action>
        </>
      )}
      <Action onClick={() => set('choose')}>{t('common.cancel')}</Action>
    </>
  );
}

function Plans({ go }) {
  const t = useT();
  const [step, set] = useState('ready');
  const [source, change] = useState('App Store');
  const [device, select] = useState('Studio Mac');
  const billing = (name) => go('profile=' + name + '&settings=billing');
  const direct = source === 'Direct';
  const notice = {
    restored: t('mobile.premium.result.restored'),
    purchased: t('mobile.premium.result.thanks'),
    pending: t('mobile.premium.result.pending'),
    inactive: t('mobile.premium.result.restoreInactive'),
    missing: t('mobile.premium.result.restoreNone'),
    canceled: 'Purchase canceled. Your plan stays the same.',
    released: device + ' has been removed from the sample plan. This device can now be activated.',
  };
  return (
    <>
      <label>
        Billing source
        <select
          value={source}
          onChange={(e) => {
            change(e.target.value);
            set('ready');
          }}
        >
          <option>App Store</option>
          <option>Google Play</option>
          <option>Direct</option>
        </select>
      </label>
      <div className="lab-card">
        <strong>{source} · Premium</strong>
        <p>
          The free plan supports {MAX_FREE_VIEWS} custom views. You can test a purchase, an expired
          subscription or a full device list. No payment is collected.
        </p>
      </div>
      {step === 'ready' ? (
        <>
          <Action primary onClick={() => set('purchase')}>
            {t('mobile.premium.subscribe')}
          </Action>
          <Action onClick={() => set('restore')}>
            {direct ? 'Check existing subscription' : t('mobile.premium.restore')}
          </Action>
          <Action onClick={() => set('devices')}>Device limit reached</Action>
          <Action onClick={() => billing('free')}>Open Free</Action>
          <Action onClick={() => billing('expired')}>Open expired subscription</Action>
          <Action onClick={() => billing('studio')}>Open Premium</Action>
        </>
      ) : (
        <>
          {step === 'purchase' && (
            <>
              <Notice>
                {direct
                  ? 'Preview checkout for an annual subscription.'
                  : 'Approve an annual subscription in ' + source + '?'}
              </Notice>
              <Action primary onClick={() => set('purchased')}>
                Approve purchase
              </Action>
              <Action onClick={() => set('pending')}>Wait for approval</Action>
              <Action onClick={() => set('canceled')}>{t('common.cancel')}</Action>
            </>
          )}
          {step === 'restore' && (
            <>
              <p>Choose the response from {source}.</p>
              <Action primary onClick={() => set('restored')}>
                Active subscription
              </Action>
              <Action onClick={() => set('inactive')}>Expired subscription</Action>
              <Action onClick={() => set('missing')}>No purchase found</Action>
            </>
          )}
          {step === 'devices' && (
            <>
              <label>
                All 3 devices in use
                <select value={device} onChange={(e) => select(e.target.value)}>
                  <option>Studio Mac</option>
                  <option>Studio iPhone</option>
                  <option>Home computer</option>
                </select>
              </label>
              <Action onClick={() => billing('limit')}>Open full device list</Action>
              <Action primary onClick={() => set('released')}>
                Remove {device}
              </Action>
            </>
          )}
          <Notice>{notice[step]}</Notice>
          {step === 'pending' && (
            <Action primary onClick={() => set('purchased')}>
              Approve now
            </Action>
          )}
          {['restored', 'purchased', 'released'].includes(step) && (
            <Action primary onClick={() => billing('studio')}>
              Open Premium
            </Action>
          )}
          {['inactive', 'missing', 'canceled'].includes(step) && (
            <Action primary onClick={() => billing(step === 'inactive' ? 'expired' : 'free')}>
              View plan
            </Action>
          )}
          <Action onClick={() => set('ready')}>{t('common.back')}</Action>
        </>
      )}
    </>
  );
}

export function Setup({ kind, go }) {
  const Screen = { setup: Connection, permissions: Permissions, transfer: Transfer, plans: Plans }[kind];
  return <Screen go={go} />;
}
