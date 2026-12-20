import React, { useEffect, useState } from 'react';
import { demoBackend } from '../../src/demo/runtime';

// Sample IDs stand in for the two password fields. No text, device access,
// file operation, account credential or keychain request is accepted here.
import { portablePasswords as passwords } from './settingsSystem';
const drives = { studio: { name: 'Studio USB', mb: 8192 }, travel: { name: 'Travel USB', mb: 384 } };
const vacant = { drive: 'studio', config: true, mail: true, remove: false };
const call = (action, data) => demoBackend.invoke('portable.preview.' + action, data);

export function PortablePasswordSelect(props) {
  return (
    <select {...props}>
      <option value="">Choose a sample password</option>
      {passwords.map((text) => (
        <option value={text} key={text}>
          {text}
        </option>
      ))}
    </select>
  );
}

function Password({ label, value, onChange }) {
  return (
    <label>
      {label}
      <select aria-label={label} value={value} onChange={(event) => onChange(event.target.value)}>
        <option value="">Choose a sample password</option>
        {passwords.map((text, i) => (
          <option value={i + 1} key={text}>
            {text}
          </option>
        ))}
      </select>
    </label>
  );
}
function Action({ primary, ...props }) {
  return <button type="button" className={primary ? 'lab-action primary' : 'lab-action'} {...props} />;
}
function Message({ children }) {
  return children ? (
    <div className="lab-status" role="status">
      {children}
    </div>
  ) : null;
}

export function Portable({ go }) {
  const [copy, setCopy] = useState(null);
  const [draft, setDraft] = useState(vacant);
  const [step, setStep] = useState('loading');
  const [phase, setPhase] = useState(0);
  const [current, setCurrent] = useState('');
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [notice, setNotice] = useState('');
  const [fail, setFail] = useState(false);
  const patch = (change) => setDraft({ ...draft, ...change });
  const mismatch = !!again && password !== again;
  const { drive, config, mail, remove } = draft;
  const needed = 280 + (config ? 16 : 0) + (mail ? 420 : 0);
  const enough = drives[drive]?.mb >= needed;
  const phases = [
    'Copying the app',
    ...(config ? ['Copying accounts and settings'] : []),
    ...(mail ? ['Copying mail'] : []),
    'Verifying the copy',
  ];

  function show(next, text = '') {
    setStep(next);
    setNotice(text);
    setCurrent('');
    setPassword('');
    setAgain('');
  }
  useEffect(() => {
    let live = true;
    call('get').then((data) => {
      if (!live) return;
      setCopy(data);
      setStep(data ? 'locked' : 'create');
    });
    return () => {
      live = false;
    };
  }, []);
  useEffect(() => {
    if (step !== 'copying') return;
    const timer = setTimeout(async () => {
      if (phase + 1 < phases.length) {
        setPhase(phase + 1);
        return;
      }
      if (fail) {
        setStep('create');
        setNotice(
          'Verification failed. The computer still has every message and account. Turn off the failure preview and try again.',
        );
        return;
      }
      const result = await call('save', { ...draft, password });
      setCopy(result);
      show(
        'running',
        result.remove
          ? 'Copy verified. Removal is shown only in this simulation. Your demo inbox is unchanged.'
          : 'Copy verified. The original remains on the sample computer.',
      );
    }, 750);
    return () => clearTimeout(timer);
  }, [step, phase, phases.length, draft, password, fail]);

  function begin() {
    setNotice('');
    setPhase(0);
    setStep('copying');
  }
  async function change() {
    if (current !== copy.password) {
      setNotice('The current sample password does not match.');
      return;
    }
    const next = await call('save', { ...copy, password });
    setCopy(next);
    show('running', 'Sample password changed. Lock the drive to try the new password.');
  }
  async function reset() {
    await call('clear');
    setCopy(null);
    setDraft(vacant);
    setFail(false);
    show('create');
  }
  const credentials = (
    <>
      <Password label="Drive password" value={password} onChange={setPassword} />
      <Password label="Confirm password" value={again} onChange={setAgain} />
      {mismatch && <p role="alert">The sample passwords do not match.</p>}
    </>
  );
  return (
    <>
      <p>Windows preview with fictional drives and passwords. No files or accounts leave this browser.</p>
      {step === 'loading' && <Message>Checking for a sample drive…</Message>}
      {step === 'create' && (
        <>
          <section className="lab-card">
            <label>
              Destination
              <select
                aria-label="Destination"
                value={drive}
                onChange={(e) => patch({ drive: e.target.value })}
              >
                {Object.entries(drives).map(([id, d]) => (
                  <option key={id} value={id}>
                    {d.name}
                  </option>
                ))}
                <option value="">Missing drive</option>
              </select>
            </label>
            {!drive ? (
              <Message>Drive disconnected. Choose a sample drive to reconnect.</Message>
            ) : (
              <p>
                {drives[drive].mb.toLocaleString()} MB free · {needed} MB needed
              </p>
            )}
            {drive && !enough && (
              <Message>Not enough space. Choose Studio USB or leave mail on this computer.</Message>
            )}
            <label>
              <input
                type="checkbox"
                checked={config}
                onChange={(e) => patch({ config: e.target.checked, mail: false, remove: false })}
              />{' '}
              Copy accounts and settings
            </label>
            <label>
              <input
                type="checkbox"
                checked={mail}
                disabled={!config}
                onChange={(e) => patch({ mail: e.target.checked, remove: false })}
              />{' '}
              Copy all mail
            </label>
            <label>
              <input
                type="checkbox"
                disabled={!mail}
                checked={remove}
                onChange={(e) => patch({ remove: e.target.checked })}
              />{' '}
              Remove originals after verification
            </label>
            {!mail && <p>Only a complete copy can replace the original.</p>}
          </section>
          <section className="lab-card">
            {credentials}
            <label>
              <input type="checkbox" checked={fail} onChange={(e) => setFail(e.target.checked)} /> Simulate a
              verification failure
            </label>
          </section>
          <Action
            primary
            disabled={!drive || !enough || !password || !again || mismatch}
            onClick={() => (remove ? setStep('confirm') : begin())}
          >
            Create portable copy
          </Action>
        </>
      )}
      {step === 'confirm' && (
        <section className="lab-card">
          <strong>Remove mail and accounts from the sample computer?</strong>
          <p>
            Only the verified drive will retain the simulated originals. The browser inbox will stay
            available.
          </p>
          <Action primary onClick={begin}>
            Copy, then remove
          </Action>
          <Action onClick={() => setStep('create')}>Cancel</Action>
        </section>
      )}
      {step === 'copying' && (
        <>
          <Message>
            {phases[phase]} · {phase + 1} of {phases.length}
          </Message>
          <progress
            aria-label="Portable copy"
            max={phases.length}
            value={phase + 1}
            style={{ width: '100%' }}
          />
          <Action
            onClick={() =>
              show('missing', 'Copy interrupted. All original data remains on the sample computer.')
            }
          >
            Disconnect drive
          </Action>
        </>
      )}
      {step === 'missing' && (
        <>
          <strong>Drive disconnected</strong>
          <p>Writes are paused until the drive is connected again.</p>
          <Action primary onClick={() => show(copy ? 'locked' : 'create')}>
            Reconnect drive
          </Action>
        </>
      )}
      {step === 'locked' && (
        <section className="lab-card">
          <strong>Unlock {drives[copy.drive].name}</strong>
          <Password label="Current password" value={current} onChange={setCurrent} />
          <Action
            primary
            disabled={!current}
            onClick={() =>
              current === copy.password
                ? show('running')
                : setNotice('Choose the sample password used to create this copy.')
            }
          >
            Unlock
          </Action>
        </section>
      )}
      {step === 'running' && (
        <>
          <section className="lab-card">
            <strong>Running from {drives[copy.drive].name}</strong>
            <p>
              {copy.mail ? 'Mail, accounts and settings' : copy.config ? 'Accounts and settings' : 'App only'}{' '}
              · {copy.remove ? 'Stored only on the sample drive' : 'Originals retained'}
            </p>
            <Action onClick={() => show('change')}>Change password</Action>
            <Action onClick={() => show('locked')}>Lock now</Action>
            <Action onClick={() => show('missing', 'The sample drive was ejected safely.')}>
              Eject safely
            </Action>
            <Action onClick={() => show('missing', 'The drive was unplugged while in use.')}>
              Simulate a missing drive
            </Action>
          </section>
        </>
      )}
      {step === 'change' && (
        <section className="lab-card">
          <Password label="Current password" value={current} onChange={setCurrent} />
          {credentials}
          <Action primary disabled={!current || !password || !again || mismatch} onClick={change}>
            Save new password
          </Action>
          <Action onClick={() => show('running')}>Cancel</Action>
        </section>
      )}
      <Message>{notice}</Message>
      {copy && <Action onClick={reset}>Reset sample drive</Action>}
      {step !== 'copying' && <Action onClick={() => go('settings=portable')}>Open Portable settings</Action>}
    </>
  );
}
