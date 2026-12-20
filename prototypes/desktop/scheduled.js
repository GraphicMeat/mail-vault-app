import { addDays, wallClockAt, zonedTimeToEpoch } from '../../src/utils/scheduledTime.js';

// Simulated delivery only runs in an open preview, or on an explicit clock advance.
function seed([studio, personal]) {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const today = wallClockAt(Date.now(), tz).slice(0, 10);
  return [
    [
      studio,
      '09:00',
      'nell@smokehouse.design',
      'Final print proof',
      'Hi Nell,\n\nThe warmer version looks great. Can we send that one to Skewer for a proof?\n\nRowan',
    ],
    [
      personal,
      '14:30',
      'ida.marsh@fastmail.example',
      'Copenhagen station',
      'Hi Ida,\n\nLet’s meet by the west entrance when your train arrives. I’ll bring the map.\n\nRowan',
    ],
  ].map(([account, time, to, subject, text], i) => {
    const localTime = addDays(today, i + 1) + 'T' + time;
    const uid = i + 1;
    return {
      id: 'scheduled-' + uid,
      uid,
      accountId: account.id,
      mailbox: 'Scheduled',
      status: 'queued',
      localTime,
      tz,
      fireAt: zonedTimeToEpoch(localTime, tz),
      envelope: JSON.stringify({ from: account.email, to }),
      email: { to, subject, text },
    };
  });
}

const addresses = (line = '') =>
  line
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((address) => ({ address }));
const summary = ({ email, ...row }) => row;

export async function scheduled(backend, data, saved, method, p) {
  const queue = (data.scheduled ??= seed(backend.accounts));
  if (method === 'scheduled.list') return queue.map(summary).sort((a, b) => a.fireAt - b.fireAt);
  if (method === 'scheduled.demo_tick') {
    const due = queue.filter((row) => row.status === 'queued' && row.fireAt <= p.at);
    for (const row of due) {
      if (p.outcome === 'failed' || p.outcome === 'uncertain') {
        row.status = p.outcome;
        row.attempts = (row.attempts || 0) + 1;
        row.lastError = p.outcome === 'failed' ? 'Demo server unavailable' : 'Connection lost after upload';
        saved(null);
      } else await scheduled(backend, data, saved, 'scheduled.send_now', { id: row.id });
      await backend.invoke('demo_emit_event', {
        event: 'scheduled-send',
        payload: { id: row.id, status: row.status },
      });
    }
    return due.length;
  }
  if (method === 'maildir_read') {
    const row = queue.find((r) => r.accountId === p.accountId && r.uid === p.uid);
    if (!row) return null;
    const { to, cc, bcc, attachments = [], ...body } = row.email;
    return { ...body, attachments, to: addresses(to), cc: addresses(cc), bcc: addresses(bcc) };
  }

  const create = method === 'scheduled.create';
  const uid = create ? data.next++ : null;
  const row = create
    ? { id: 'scheduled-' + uid, uid, accountId: p.accountId, mailbox: 'Scheduled', status: 'queued' }
    : queue.find((r) => r.id === p.id);
  if (!row) {
    if (method === 'scheduled.cancel') return null;
    throw new Error('E_SCHEDULED_NOT_EDITABLE');
  }
  if (create || method === 'scheduled.update') {
    const { localTime, tz, fireAt, email, remindDays } = p;
    Object.assign(row, { localTime, tz, fireAt });
    if (email) {
      const from = p.account?.fromEmail || p.account?.email;
      row.email = email;
      row.envelope = JSON.stringify({ from, to: email.to, remindDays });
    }
    if (create) queue.push(row);
    return saved(summary(row));
  }
  if (method === 'scheduled.send_now') {
    // This is the in-memory simulator in src/demo/backend.js, never the native bridge.
    if (row.status === 'sending') return summary(row);
    row.status = 'sending';
    try {
      await backend.invoke('smtp_send_email', { accountId: row.accountId, email: row.email });
    } catch (e) {
      row.status = 'failed';
      saved(null);
      throw e;
    }
    row.status = 'sent';
  }
  data.scheduled = queue.filter((r) => r !== row);
  return saved(row.status === 'sent' ? summary(row) : null);
}
