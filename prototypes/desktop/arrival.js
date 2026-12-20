// Use the same MIME generator and saved mailbox as the initial workspace.
// The simulated clock in Test center applies only to notification decisions.
export function receiveSample(makeMessage, messages, accountId) {
  const uid = messages.reduce((max, row) => Math.max(max, Number(row.uid) || 0), 0) + 1;
  const proof = String(uid).slice(-4);
  const row = makeMessage(
    {
      accountId,
      uid,
      from: { name: 'Ana Brandt', address: 'ana@sizzlemedia.co' },
      subject: 'Print proof ' + proof + ' is ready',
      text: 'Hi Rowan, can you approve this proof before Friday?\n\nThe press sent it this afternoon. I checked the colours and the trim and both look good to me.\n\nAna',
      unread: true,
      attachment: { name: 'proof-' + proof + '.pdf', mimeType: 'application/pdf', size: 589 },
    },
    Date.now(),
  );
  messages.push(row);
  return row;
}

// Follow the native decision order for a direct, unfiltered inbox delivery.
export function sampleDecision(settings, row, { access, time, quiet, focus }) {
  const account = settings.accounts[row.accountId];
  const { start = '22:00', end = '07:00' } = account?.quietHours || {};
  const muted = quiet && (start > end ? time >= start || time < end : time >= start && time < end);
  const address = row.from.address.toLowerCase();
  const sender = settings.importantSenders?.find((entry) =>
    [address, address.split('@')[1]].includes(entry.match.trim().toLowerCase()),
  );
  const silence = (reason, status) => ({ deliver: false, reason, status });
  if (access === 'Denied') return silence('notifications-off', 'Permission denied');
  if (focus) return silence('focus-hold', 'Held until Focus ends');
  if (!settings.enabled) return silence('notifications-off', 'Notifications are off');
  if (sender && (!muted || sender.throughQuietHours !== false))
    return { deliver: true, reason: 'priority-allowlist' };
  if (muted) return silence('quiet-hours', 'Quiet hours');
  if (account?.enabled === false) return silence('account-muted', 'Account muted');
  if (account?.folders && !account.folders.includes(row.mailbox))
    return silence('folder-not-watched', 'Inbox notifications are off');
  return { deliver: true, reason: 'delivered-default' };
}
