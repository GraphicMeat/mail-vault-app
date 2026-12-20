import React, { useEffect, useState } from 'react';
import { demoBackend, flushDemoPersistence } from '../../src/demo/runtime';
import { notify, useFocusStore } from '../../src/stores/focusStore';
import { usePrivacyStore } from '../../src/stores/privacyStore';
import { useMailStore } from '../../src/stores/mailStore';
import { recountNativeInbox } from '../../src/stores/unreadCounts';
import { invalidateRestoreDescriptors } from '../../src/services/cacheManager';
import { sampleDecision } from './arrival';
import { useSettingsStore } from '../../src/stores/settingsStore';
import { useSnoozeStore } from '../../src/stores/snoozeStore';
import { useFollowUpStore } from '../../src/stores/followUpStore';
import { useScheduledStore } from '../../src/stores/scheduledStore';

const rpc = (method, params) => demoBackend.invoke('daemon_rpc', { method, params });
const sample = demoBackend.accounts[0];

function Choice({ label, values, value, set }) {
  return (
    <label>
      {label}
      <select value={value} onChange={(e) => set(e.target.value)}>
        {values.map((v) => (
          <option key={v}>{v}</option>
        ))}
      </select>
    </label>
  );
}
function Action({ children, primary = false, ...props }) {
  return (
    <button className={'lab-action' + (primary ? ' primary' : '')} {...props}>
      {children}
    </button>
  );
}
function Result({ children }) {
  return children ? (
    <div className="lab-status" role="status">
      {children}
    </div>
  ) : null;
}

function Clock({ go }) {
  const rows = useScheduledStore((s) => s.rows);
  const snoozes = useSnoozeStore((s) => s.rows);
  const reminders = useFollowUpStore((s) => s.rows);
  const [outcome, set] = useState('Deliver');
  const [at, select] = useState(null);
  const [result, note] = useState('');
  const pending = rows.filter((row) => row.status === 'queued').sort((a, b) => a.fireAt - b.fireAt);
  const next = pending.find((r) => r.id === at) || pending[0];
  useEffect(() => {
    useScheduledStore.getState().loadRows();
  }, []);
  async function advance(time) {
    const count = await rpc('scheduled.demo_tick', {
      at: time,
      outcome: { Deliver: 'sent', Reject: 'failed', 'Lose confirmation': 'uncertain' }[outcome],
    });
    await useScheduledStore.getState().loadRows();
    note(
      new Date(time).toLocaleString() +
        ' · ' +
        count +
        {
          Deliver: ' delivered to demo Sent.',
          Reject: ' failed. Retry from Scheduled.',
          'Lose confirmation': ' need a decision. Check Sent before retrying.',
        }[outcome],
    );
  }
  return (
    <>
      <p>
        Advance to a delivery time. This processes all queued messages and reminders due by then. Edit or
        cancel in Scheduled. While this page is open, due messages also run on a timer.
      </p>
      {pending.length ? (
        <div className="desk-group">
          {pending.map((row) => (
            <button
              key={row.id}
              className="desk-row"
              aria-pressed={next === row}
              onClick={() => select(row.id)}
            >
              <span>
                {JSON.parse(row.envelope).to}
                <small>
                  {new Date(row.fireAt).toLocaleString()} · {row.tz}
                </small>
              </span>
              {next === row ? '✓' : ''}
            </button>
          ))}
        </div>
      ) : (
        <p>No pending deliveries. Schedule one in Compose or reset the profile.</p>
      )}
      <p>
        {snoozes.filter((r) => r.state === 'snoozed').length} snoozed ·{' '}
        {reminders.filter((r) => r.state === 'due').length} follow-ups due ·{' '}
        {reminders.filter((r) => r.state === 'waiting').length} waiting
      </p>
      <Choice
        label="Provider response"
        values={['Deliver', 'Reject', 'Lose confirmation']}
        value={outcome}
        set={set}
      />
      {next && (
        <Action primary onClick={() => advance(next.fireAt)}>
          Advance to selected time
        </Action>
      )}
      <Action onClick={() => advance(Date.now() + 86400000)}>Advance one day</Action>
      <Result>{result}</Result>
      <Action onClick={() => go('action=scheduled')}>Open Scheduled</Action>
      <Action onClick={() => go('action=compose')}>Compose a message</Action>
      <p>Use ida.marsh@fastmail.example to try a Copenhagen time zone suggestion.</p>
    </>
  );
}

function Queue({ go }) {
  const [step, move] = useState('draft');
  const [text, edit] = useState('The print proof looks good. Please send it to the studio.');
  const [delay, tick] = useState(5);
  const [connection, set] = useState('Offline');
  const [alias, from] = useState(sample.email);
  const [sign, signature] = useState(true);
  const content = text + (sign ? '\n\nRowan · Prime Cut Studio' : '');
  useEffect(() => {
    if (step !== 'undo') return;
    const timer = setTimeout(() => {
      if (delay > 1) tick(delay - 1);
      else send();
    }, 1000);
    return () => clearTimeout(timer);
  }, [step, delay, connection]);
  async function send() {
    if (connection !== 'Online') {
      move(connection === 'Offline' ? 'queued' : 'rejected');
      return;
    }
    move('sending');
    try {
      await demoBackend.invoke('smtp_send_email', {
        accountId: sample.id,
        email: { to: 'nell@smokehouse.design', subject: 'Final proof', text: content, from: alias },
      });
      await flushDemoPersistence();
      move('sent');
    } catch {
      move('rejected');
    }
  }
  return (
    <>
      <div className="lab-card">
        <strong>Final proof</strong>
        <small>To Nell Okafor · nell@smokehouse.design</small>
        {step === 'draft' ? (
          <>
            <Choice
              label="From"
              value={alias}
              values={[sample.email, 'proofs@primecut.example']}
              set={from}
            />
            <textarea aria-label="Message" value={text} rows={4} onChange={(e) => edit(e.target.value)} />
            <label>
              <input type="checkbox" checked={sign} onChange={(e) => signature(e.target.checked)} />
              Include studio signature
            </label>
          </>
        ) : (
          <>
            <small>From {alias}</small>
            <div style={{ whiteSpace: 'pre-wrap' }}>{content}</div>
          </>
        )}
      </div>
      <Choice label="Connection" values={['Offline', 'Reject send', 'Online']} value={connection} set={set} />
      <Result>
        {
          {
            queued: 'In Outbox. Switch to Online and retry.',
            rejected: 'Rejected by the sample provider. Your draft is safe.',
            sent: 'Saved to demo Sent. No external delivery.',
            sending: 'Saving…',
            undo: 'Sending in ' + delay + ' seconds.',
          }[step]
        }
      </Result>
      {step === 'draft' && (
        <Action
          disabled={!text.trim()}
          primary
          onClick={() => {
            tick(5);
            move('undo');
          }}
        >
          Send sample
        </Action>
      )}
      {step === 'undo' && (
        <>
          <Action primary onClick={() => move('draft')}>
            Undo send
          </Action>
          <Action onClick={send}>Send now</Action>
        </>
      )}
      {['rejected', 'queued'].includes(step) && (
        <>
          <Action primary onClick={send}>
            Retry
          </Action>
          <Action onClick={() => move('draft')}>Return to draft</Action>
        </>
      )}
      {step === 'sent' && <Action onClick={() => move('draft')}>Start again</Action>}
      <Action onClick={() => go('profile=delay&action=compose')}>Open Compose with undo</Action>
    </>
  );
}
function Offline({ go }) {
  const rows = ['Prime Cut · Final proof', 'Studio Accounts · Invoice', 'Family · Sunday lunch'];
  const [saved, save] = useState([]);
  const [state, set] = useState('Offline');
  const [result, note] = useState('');
  function mark() {
    const ok = state === 'Online' ? [0, 1, 2] : state === 'Account unavailable' ? [0, 2] : [0];
    const applied = ok.filter((i) => !saved.includes(i));
    const total = Array.from(new Set([...saved, ...ok]));
    save(total);
    note(
      applied.length +
        ' newly marked read · ' +
        (3 - total.length) +
        ' skipped. ' +
        (total.length === 3 ? 'All caught up.' : 'Only unresolved messages will be retried.'),
    );
  }
  return (
    <>
      <p>
        Three accounts, one offline copy. Simulate a batch and retry only the skipped IDs. The sample below is
        independent of your inbox.
      </p>
      <div className="lab-card">
        {rows.map((r, i) => (
          <div key={r}>
            {r}
            <small>
              {saved.includes(i) ? 'Read' : i === 0 ? 'Unread · downloaded' : 'Unread · server only'}
            </small>
          </div>
        ))}
      </div>
      <Choice
        label="Connection"
        value={state}
        values={['Offline', 'Account unavailable', 'Online']}
        set={set}
      />
      <Action primary onClick={mark} disabled={saved.length === 3}>
        {saved.length ? 'Retry skipped' : 'Mark three as read'}
      </Action>
      <Result>{result}</Result>
      <Action
        onClick={() => {
          save([]);
          note('');
        }}
      >
        Reset batch
      </Action>
      <Action onClick={() => go('panel=search&source=local')}>Search downloaded mail</Action>
    </>
  );
}

export function Operations({ kind, go, checkUpdate }) {
  const Component = {
    schedule: Clock,
    queue: Queue,
    offline: Offline,
    alerts: Alerts,
    files: Files,
    ai: Writing,
    code: Code,
    system: Systems,
    renderer: Engine,
  }[kind];
  return Component ? <Component go={go} checkUpdate={checkUpdate} /> : null;
}

async function showArrival(accountId) {
  // The message is already in the mock cache. No network refresh is needed.
  invalidateRestoreDescriptors(accountId);
  await recountNativeInbox(accountId, { arrivalCount: 1 });
  const mail = useMailStore.getState();
  if (mail.unifiedInbox && (mail.unifiedFolder || 'INBOX') === 'INBOX')
    await mail.loadUnifiedInbox(null, 'INBOX');
  else if (mail.activeAccountId === accountId && mail.activeMailbox === 'INBOX')
    await mail.loadEmails({ rereadFlags: true });
}

function Alerts({ go }) {
  const settings = useSettingsStore((s) => s.notificationSettings);
  const hidden = useSettingsStore((s) => s.hiddenAccounts);
  const enabled = useSettingsStore((s) => s.badgeEnabled);
  const badge = useSettingsStore((s) => s.badgeMode);
  const unread = useSettingsStore((s) => s.unreadPerAccount);
  const total = useMailStore((s) => s.emails.length);
  const privacy = usePrivacyStore((s) => s.enabled);
  const accounts = useMailStore((s) => s.accounts);
  const inboxes = demoBackend.accounts.filter(
    (a) => !hidden[a.id] && accounts.some((current) => current.id === a.id),
  );
  const [selected, select] = useState('');
  const inbox = inboxes.find((a) => a.email === selected) || inboxes[0];
  const [access, set] = useState('Allowed');
  const [time, edit] = useState('23:30');
  const [status, note] = useState('');
  const [busy, setBusy] = useState(false);
  const [override, toggle] = useState(null);
  const hours = settings.accounts[inbox?.id]?.quietHours;
  const quiet = override ?? !!hours?.enabled;
  const { start = '22:00', end = '07:00' } = hours || {};
  const counter = badge === 'total' ? total : inboxes.reduce((sum, a) => sum + (unread[a.id] || 0), 0);
  const chime = settings.sound && settings.sound !== 'none' ? settings.sound : 'Silent';

  async function arrive() {
    setBusy(true);
    note('');
    let received = false;
    try {
      const row = await demoBackend.invoke('demo_receive_mail', { accountId: inbox.id });
      received = true;
      const decision = sampleDecision(settings, row, {
        access,
        time,
        quiet,
        focus: useFocusStore.getState().endsAt,
      });
      const preview = settings.showPreview && !privacy;
      const title = preview ? row.from.name : 'New mail';
      const body = preview ? row.subject : '';
      const alert = notify(
        title,
        body,
        settings.sound,
        { sampleArrival: true, accountId: inbox.id, mailbox: row.mailbox, uid: row.uid },
        { accountId: inbox.id, folder: row.mailbox, from: row.from.address },
        decision,
      );
      const [result] = await Promise.all([alert, showArrival(inbox.id), flushDemoPersistence()]);
      note(
        decision.deliver
          ? [title, body, result ? chime : 'Could not play sound'].filter(Boolean).join(' · ')
          : 'Delivered to Inbox · ' + decision.status,
      );
    } catch (error) {
      console.warn('Sample delivery failed', error);
      note(
        received
          ? 'Delivered. Refresh the inbox to see the new mail.'
          : 'Inbox unavailable. Try another account.',
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <p>Deliver a sample email to your demo inbox. Permission and time only change the alert.</p>
      {inbox ? (
        <Choice
          label="Inbox"
          value={inbox.email}
          set={(email) => {
            select(email);
            toggle(null);
            note('');
          }}
          values={inboxes.map((a) => a.email)}
        />
      ) : (
        <p>No visible demo inbox. Choose a profile with sample mail to try delivery.</p>
      )}
      <Choice
        label={globalThis.__MV_PHONE__ ? 'Push permission' : 'System permission'}
        value={access}
        set={set}
        values={['Allowed', 'Denied']}
      />
      <label>
        Local arrival time
        <input type="time" value={time} onChange={(e) => edit(e.target.value)} />
      </label>
      <label>
        <input type="checkbox" checked={quiet} onChange={(e) => toggle(e.target.checked)} />
        Quiet hours · {start} – {end}
      </label>
      <Action primary onClick={arrive} aria-busy={busy} disabled={busy || !inbox || !time}>
        {busy ? 'Receiving…' : 'Receive sample message'}
      </Action>
      <Result>{status}</Result>
      <small>
        New email sound · {settings.enabled ? chime : 'Notifications off'}
        {' · '}Badge · {enabled ? counter + ' ' + badge : 'Off'}
      </small>
      <Action onClick={() => go('settings=mail-preferences&section=notifications')}>
        Notification settings
      </Action>
    </>
  );
}
function Writing({ go }) {
  const [mode, choose] = useState('On device');
  const [tone, set] = useState('Concise');
  const [allow, grant] = useState(false);
  const [result, write] = useState('');
  const original =
    'Hi Nell, just getting in touch to ask if we could have the final proof by Thursday, if that works for you? Thanks, Rowan';
  const [draft, insert] = useState(original);
  return (
    <>
      <p>
        Compare a sample rewrite with your draft. Suggestions are fixed examples. No text leaves the browser.
      </p>
      <div className="lab-card">{draft}</div>
      <Choice
        label="Provider"
        value={mode}
        set={(v) => {
          choose(v);
          write('');
          grant(false);
        }}
        values={['On device', 'External endpoint', 'Endpoint offline']}
      />
      {mode !== 'On device' && (
        <label>
          <input type="checkbox" checked={allow} onChange={(e) => grant(e.target.checked)} />
          Allow this simulated request
        </label>
      )}
      <Choice
        label="Tone"
        value={tone}
        set={(v) => {
          set(v);
          write('');
        }}
        values={['Concise', 'Friendly', 'Formal']}
      />
      <Action
        primary
        disabled={mode !== 'On device' && !allow}
        onClick={() =>
          write(
            mode === 'Endpoint offline'
              ? 'Connection failed. Change provider and retry.'
              : {
                  Concise: 'Nell, please send the final proof by Thursday. Thanks, Rowan',
                  Friendly: 'Hi Nell, could you send the proof by Thursday? Thanks for all your help! Rowan',
                  Formal: 'Dear Nell, please confirm delivery of the final proof by Thursday. Regards, Rowan',
                }[tone],
          )
        }
      >
        Rewrite sample
      </Action>
      <Result>{result}</Result>
      {result && mode !== 'Endpoint offline' && (
        <Action
          onClick={() => {
            insert(result);
            write('');
          }}
        >
          Replace draft
        </Action>
      )}
      {draft !== original && <Action onClick={() => insert(original)}>Undo replacement</Action>}
      <Action onClick={() => go('settings=ai-providers')}>AI settings</Action>
    </>
  );
}
function Files({ go }) {
  const [view, set] = useState('PDF preview');
  const [state, note] = useState('');
  const [error, fail] = useState(false);
  const file = demoBackend
    .snapshot()
    .messages.flatMap((m) => m.attachments || [])
    .find((a) => a.name === 'round-three.pdf' || a.filename === 'round-three.pdf');
  const contents = file?.content;
  return (
    <>
      <p>
        Round three · artwork proof. Use the actual sample attachment below. Sharing, text recognition and
        printer responses stay in the demo.
      </p>
      <Choice
        label="Action"
        value={view}
        set={(v) => {
          set(v);
          note('');
        }}
        values={['PDF preview', 'Share', 'Recognize text', 'Print', 'Save to files']}
      />
      {view === 'PDF preview' && contents ? (
        <Action primary onClick={() => go('thread=launch')}>
          Open email with PDF
        </Action>
      ) : (
        <>
          <label>
            <input type="checkbox" checked={error} onChange={(e) => fail(e.target.checked)} />
            Destination unavailable
          </label>
          <Action
            primary
            onClick={() =>
              note(
                error
                  ? 'Unavailable. Choose another destination or retry.'
                  : {
                      Share: 'Shared a sample copy with Studio Files.',
                      'Recognize text': 'Sample OCR · Round three · Final proof · One page',
                      Print: 'Studio printer · 1 page completed',
                      'Save to files': 'Studio Files / round-three.pdf · 589 B',
                    }[view] || 'Choose another file.',
              )
            }
          >
            {view}
          </Action>
          <Result>{state}</Result>
        </>
      )}
      {contents && (
        <a className="lab-action" href={'data:application/pdf;base64,' + contents} download="round-three.pdf">
          Download sample PDF
        </a>
      )}
      <Action onClick={() => go('profile=media&thread=media')}>Inspect inline image</Action>
      <Action onClick={() => go('profile=media&thread=external')}>Show held image</Action>
      <Action onClick={() => go('profile=media&thread=mixed')}>See replies from Studio Accounts</Action>
      <Action onClick={() => go('profile=media&thread=locked')}>Preview locked message</Action>
      <Action onClick={() => go('profile=media&thread=unlocked')}>Preview unlocked message</Action>
    </>
  );
}
function Systems({ checkUpdate }) {
  const track = useSettingsStore((s) => s.updateTrack) || 'stable';
  const tray = useSettingsStore((s) => s.closeToTray);
  const saveTray = useSettingsStore((s) => s.setCloseToTray);
  const menu = useSettingsStore((s) => s.showMenuBar);
  const available = 'Sample update ready. Restart to apply the ' + track + ' release.';
  const [os, choose] = useState(
    { windows: 'Windows', linux: 'Linux' }[globalThis.__MV_PLATFORM__] || 'macOS',
  );
  const [channel, set] = useState('Direct');
  const [run, move] = useState('Open');
  const [status, note] = useState(checkUpdate ? available : '');
  const [failure, fail] = useState(false);
  const [dockEnabled, setDockEnabled] = useState(true);
  const minimize = os === 'macOS' ? dockEnabled : tray;
  const toggle = os === 'macOS' ? setDockEnabled : saveTray;
  const store = channel !== 'Direct';
  const dock = os === 'macOS' ? 'Dock' : 'tray';
  return (
    <>
      <p>
        Try window and update behavior for a sample installation. This does not install software or change
        your device.
      </p>
      <Choice
        label="Platform"
        value={os}
        set={(v) => {
          choose(v);
          set('Direct');
          move('Open');
          note('');
        }}
        values={['macOS', 'Windows', 'Linux']}
      />
      <Choice
        label="Distribution"
        value={channel}
        set={(v) => {
          set(v);
          note('');
        }}
        values={[
          'Direct',
          os === 'macOS' ? 'App Store' : os === 'Windows' ? 'Microsoft Store' : 'Package manager',
        ]}
      />
      <div className="lab-card">
        <strong>{run}</strong>
        {os === 'Linux' && <p>Menu bar · {menu ? 'File and Logs visible' : 'Hidden'}</p>}
        <label>
          <input type="checkbox" checked={minimize} onChange={(e) => toggle(e.target.checked)} />
          Keep running in {dock}
        </label>
        <Action
          onClick={() => move(run === 'Open' ? (minimize ? 'Background · ' + dock : 'Closed') : 'Open')}
        >
          {run === 'Open' ? 'Close window' : 'Reopen MailVault'}
        </Action>
        <Action
          onClick={async () => {
            move('Open');
            const handler = await demoBackend.invoke('mailto_default_status');
            note(
              handler.isDefault
                ? 'Opened a sample mailto link in MailVault. Choose Compose to try the editor.'
                : 'Another app handles mail links. Make MailVault the default in Mail preferences to try again.',
            );
          }}
        >
          Open a mail link
        </Action>
      </div>
      <label>
        <input type="checkbox" checked={failure} onChange={(e) => fail(e.target.checked)} />
        Block update service
      </label>
      <Action
        primary
        onClick={() =>
          note(
            failure
              ? 'Service unavailable. Try again when online.'
              : store
                ? 'Managed by ' + channel + '. In-app updates are hidden.'
                : available,
          )
        }
      >
        Check for updates
      </Action>
      <Result>{status}</Result>
      {status.includes('ready') && (
        <Action
          onClick={() => {
            move('Open');
            note('Restarted on the ' + track + ' sample release.');
          }}
        >
          Restart preview
        </Action>
      )}
      <Action onClick={() => go('action=compose')}>Open Compose</Action>
      <Action
        onClick={() =>
          go(
            'settings=mail-preferences&section=behavior&platform=' +
              { macOS: 'mac', Windows: 'windows', Linux: 'linux' }[os] +
              (store ? '&channel=store' : ''),
          )
        }
      >
        Mail preferences
      </Action>
    </>
  );
}
function Code() {
  const [status, set] = useState('');
  const [hidden, hide] = useState(false);
  return (
    <>
      {!hidden && (
        <div className="lab-card">
          <small>Studio sign-in · sample message</small>
          <strong>813 204</strong>
          <Action
            primary
            onClick={async () => {
              try {
                await navigator.clipboard.writeText('813204');
                set('Sample copied.');
              } catch {
                set('Clipboard blocked. Select the code above to copy.');
              }
            }}
          >
            Copy sample code
          </Action>
        </div>
      )}
      <Result>{status}</Result>
      <Action
        onClick={() => {
          set('');
          hide(!hidden);
        }}
      >
        {hidden ? 'Show again' : 'Dismiss'}
      </Action>
    </>
  );
}
function Engine({ go }) {
  const [fallback, toggle] = useState(false);
  return (
    <>
      <p>
        The native Blitz GPU renderer is unavailable in this browser. Check selection, font loading, GPU
        output and scroll performance on hardware.
      </p>
      <Action primary onClick={() => toggle(!fallback)}>
        {fallback ? 'Retry native engine' : 'Simulate renderer failure'}
      </Action>
      <Result>
        {fallback ? 'Renderer unavailable. HTML reader selected.' : 'Using the browser HTML reader.'}
      </Result>
      <Action onClick={() => go('profile=media&thread=media')}>Inspect the HTML fallback</Action>
      <Action onClick={() => go('settings=appearance&section=reading')}>Reading settings</Action>
    </>
  );
}
