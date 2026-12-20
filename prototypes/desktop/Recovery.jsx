import React, { useEffect, useState } from 'react';
import { demoBackend } from '../../src/demo/runtime';

// Each job writes to a private in-memory destination. Switching sheets pauses
// an unfinished job and preserves its checkpoint for this demo tab.
const checkpoints = new Map();
const tasks = {
  archive: ['Archive, back up and delete', 'Inbox → Vault + Studio Drive', 'backup&section=abd'],
  backup: ['Create backup', 'Vault → Studio Drive', 'backup'],
  restore: ['Restore snapshot', 'Studio Drive → Vault', 'backup&section=restore'],
  migrate: ['Migrate account', 'Studio → Personal', 'migration'],
  convert: ['Convert storage', 'Legacy archive → Maildir', 'storage'],
  import: ['Import MBOX', 'Studio.mbox → Vault', 'backup&section=restore'],
  pst: ['Import Outlook PST', 'Studio.pst → Vault', 'backup&section=restore'],
  ost: ['Import Outlook OST', 'Studio.ost → Vault', 'backup&section=restore'],
  olm: ['Import Outlook OLM', 'Studio.olm → Vault', 'backup&section=restore'],
  thunderbird: ['Import Thunderbird', 'Thunderbird profile → Vault', 'backup&section=restore'],
  snapshot: ['Restore mailbox snapshot', 'Time Capsule → Inbox', 'time-capsule'],
  index: ['Rebuild search index'],
  upload: ['Upload MBOX', 'Studio.mbox → Server', 'backup&section=restore'],
  export: ['Export MBOX', 'Vault → Studio.mbox', 'backup&section=restore'],
  eml: ['Export individual emails', 'Vault → EML files', 'backup&section=restore'],
};
const operations = {
  archive: ['archive'],
  restore: ['backup', 'restore', 'migrate', 'convert', 'snapshot', 'index'],
  import: ['import', 'pst', 'ost', 'olm', 'thunderbird', 'upload', 'export', 'eml'],
};
const faults = {
  ok: ['No interruption'],
  drive: ['Drive disconnected', 'Studio Drive disconnected.', 'Reconnect drive'],
  access: ['Permission denied', 'The destination denied write access.', 'Grant access'],
  space: ['Out of space', '1 MB available. This copy needs 2 MB.', 'Free up space'],
  limit: ['Transfer limit', 'The destination reached its transfer limit.', 'Renew allowance'],
  missing: ['Missing source', 'The source copy is unavailable.', 'Locate another copy'],
  verify: ['Verification mismatch', 'The copy differs from the original.', 'Copy again'],
  interrupt: ['Interrupted job', 'The job stopped. Your checkpoint was saved.', 'Resume'],
};
const source = ['Artwork', 'Print quote', 'Delivery', 'Proofs', 'Receipt', 'Invoice'].map((subject, i) => ({
  subject,
  body: 'Message-ID: <sample-' + i + '@studio.invalid>\nSubject: ' + subject + '\n\nStudio sample ' + i,
}));
const canMerge = (task) =>
  ['restore', 'migrate', 'import', 'upload', 'pst', 'ost', 'olm', 'thunderbird', 'snapshot'].includes(task);
const createJob = (task) => ({
  task,
  phase: 'ready',
  condition: 'ok',
  duplicates: 'skip',
  copies: [],
  removed: [],
});
function copyNext(job) {
  const { task, copies, condition } = job;
  const item = source[copies.length];
  const duplicate = canMerge(task) && item === source[1];
  if (copies.length === 2 && !['ok', 'verify'].includes(condition)) return { ...job, phase: 'blocked' };
  const skipped = duplicate && job.duplicates === 'skip';
  const content = condition === 'verify' && copies.length === 2 ? item.body.slice(0, -1) : item.body;
  const destinations = task === 'archive' ? [item.body, content] : [content];
  if (destinations.some((copy) => copy !== item.body)) return { ...job, phase: 'blocked' };
  const result = skipped ? 'Duplicate skipped' : duplicate ? 'Verified second copy' : 'Verified';
  const next = [...copies, { item, result, destinations: skipped ? [] : destinations }];
  return {
    ...job,
    copies: next,
    phase: next.length < source.length ? 'running' : task === 'archive' ? 'review' : 'complete',
  };
}

function Job({ task, go }) {
  const [job, setJob] = useState(() => checkpoints.get(task) || createJob(task));
  const { phase, copies, removed, condition } = job;
  const update = (patch) => setJob((before) => ({ ...before, ...patch }));
  const archive = task === 'archive';
  const verified = copies.filter((copy) => copy.destinations.length);
  const skipped = copies.length - verified.length;
  const partial = copies.length < source.length;
  const [label, route, settings] = tasks[task];
  const [, problem, fix] = faults[condition];
  useEffect(() => {
    checkpoints.set(task, phase === 'running' ? { ...job, phase: 'paused' } : job);
    if (phase !== 'running') return;
    const timer = setTimeout(
      () => setJob((current) => (current.phase === 'running' ? copyNext(current) : current)),
      550,
    );
    return () => clearTimeout(timer);
  }, [task, job, phase]);

  // A server copy may leave only after both independent reads agree.
  const remove = () =>
    update({
      phase: 'complete',
      removed: copies
        .filter(
          ({ item, destinations }) =>
            destinations.length === 2 && destinations.every((copy) => copy === item.body),
        )
        .map(({ item }) => item),
    });
  const button = (text, action, primary = false) => (
    <button type="button" className={'lab-action' + (primary ? ' primary' : '')} onClick={action}>
      {text}
    </button>
  );
  return (
    <>
      <div className="lab-card">
        <strong>{route}</strong>
        <p>
          {source.length} emails · 12 MB{canMerge(task) && ' · 1 duplicate'}
        </p>
        {archive && (
          <p>Both the vault and the backup must match each original before you can remove its server copy.</p>
        )}
        {task === 'convert' && (
          <p>The original archive stays available until every converted email passes verification.</p>
        )}
        {phase !== 'ready' && (
          <>
            <progress
              value={copies.length}
              max={source.length}
              aria-label="Emails processed"
              style={{ width: '100%' }}
            />
            <small>
              {copies.length} of {source.length} processed · {verified.length} verified
              {skipped > 0 && ' · ' + skipped + ' skipped'}
            </small>
          </>
        )}
      </div>
      {phase === 'ready' && (
        <>
          {canMerge(task) && (
            <label>
              Existing emails
              <select value={job.duplicates} onChange={(e) => update({ duplicates: e.target.value })}>
                <option value="skip">Skip duplicates</option>
                <option value="keep">Keep both copies</option>
              </select>
            </label>
          )}
          <label>
            After two emails
            <select value={condition} onChange={(e) => update({ condition: e.target.value })}>
              {Object.entries(faults).map(([id, [text]]) => (
                <option key={id} value={id}>
                  {text}
                </option>
              ))}
            </select>
          </label>
          {button(label, () => update({ phase: 'running' }), true)}
        </>
      )}
      {phase === 'running' && button('Pause', () => update({ phase: 'paused' }))}
      {phase === 'paused' && (
        <>
          <div role="status" className="lab-status">
            Paused. Next email is {source[copies.length].subject}.
          </div>
          {button('Resume', () => update({ phase: 'running' }), true)}
        </>
      )}
      {phase === 'blocked' && (
        <>
          <div role="status" className="lab-status">
            <strong>{source[copies.length].subject}</strong>
            <p>{problem} The original is unchanged.</p>
          </div>
          {button(fix + ' and retry', () => update({ condition: 'ok', phase: 'running' }), true)}
          {archive &&
            verified.length > 0 &&
            button('Review verified copies only', () => update({ phase: 'review' }))}
        </>
      )}
      {phase === 'review' && (
        <>
          <div role="status" className="lab-status">
            <strong>Remove {verified.length} server copies?</strong>
            <p>{verified.map((c) => c.item.subject).join(', ')}.</p>
            <p>
              {partial && source.length - verified.length + ' unverified emails stay on the server. '}Vault
              and drive copies stay available.
            </p>
          </div>
          {button('Keep all on server', () => update({ phase: 'complete' }))}
          {button('Remove verified copies', remove, true)}
        </>
      )}
      {phase === 'complete' && (
        <div role="status" className="lab-status">
          <strong>{partial ? 'Partial job' : 'Job complete'}</strong>
          <p>
            {archive
              ? removed.length + ' removed · ' + (source.length - removed.length) + ' left on server'
              : verified.length + ' copies verified · ' + skipped + ' skipped'}
          </p>
          {archive && (
            <p>
              {verified.length} in the vault · {verified.length} on Studio Drive
            </p>
          )}
        </div>
      )}
      {!!copies.length && (
        <details className="lab-card">
          <summary>Review results</summary>
          {copies.map(({ item, result }) => (
            <p key={item.subject}>
              {item.subject} · {result}
              {archive && (removed.includes(item) ? ' · Removed from server' : ' · On server')}
            </p>
          ))}
        </details>
      )}
      {phase !== 'ready' &&
        button(phase === 'complete' ? 'Start over' : 'Cancel job', () => setJob(createJob(task)))}
      {['ready', 'complete'].includes(phase) && (
        <>
          {button('Open settings', () => go('settings=' + settings))}
          {archive && button('Try backup and restore', () => go('test=restore'))}
        </>
      )}
    </>
  );
}

function IndexJob() {
  const [status, set] = useState(null);
  useEffect(() => {
    let active = true;
    const off = demoBackend.on('search-index-progress', ({ payload }) => set(payload));
    demoBackend.invoke('search_index_status').then((value) => {
      if (active) set(value);
    });
    return () => {
      active = false;
      off?.();
    };
  }, []);
  const running = status?.state === 'indexing';
  return (
    <>
      <p>Rebuild the desktop search index using this sample mailbox.</p>
      {status && (
        <div className="lab-status" role="status">
          {running ? 'Indexing' : status.complete ? 'Ready' : 'Off'} · {status.indexed} of {status.total}{' '}
          emails
          {running && <progress max={status.total} value={status.indexed} aria-label="Indexed emails" />}
        </div>
      )}
      <button
        className="lab-action primary"
        disabled={!status || running}
        onClick={() => demoBackend.invoke('search_index_rebuild')}
      >
        Rebuild index
      </button>
    </>
  );
}

export function Recovery({ kind, go }) {
  const choices = operations[kind];
  const [task, setTask] = useState(() => {
    const action = new URLSearchParams(location.search).get('action');
    return choices.includes(action) ? action : choices[0];
  });
  return (
    <>
      {choices.length > 1 && (
        <label>
          Operation
          <select value={task} onChange={(e) => setTask(e.target.value)}>
            {choices.map((id) => (
              <option key={id} value={id}>
                {tasks[id][0]}
              </option>
            ))}
          </select>
        </label>
      )}
      {task === 'index' ? <IndexJob /> : <Job key={task} task={task} go={go} />}
    </>
  );
}
