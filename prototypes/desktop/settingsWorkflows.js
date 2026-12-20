const DAY = 86400000;
const ADDRESS = 'mail@paper-house.example';
const where = ({ accountId, mailbox, uid }) => ({ accountId, mailbox, uid });
const same = (a, b) => a.accountId === b.accountId && a.mailbox === b.mailbox && a.uid === b.uid;

function followUp(m, id, remindAt) {
  const { accountId, messageId, subject, mailbox: sentMailbox, uid: sentUid } = m;
  const recipients = [m.to]
    .flat()
    .map((x) => x?.name || x?.address || x)
    .join(', ');
  return {
    id,
    accountId,
    messageId,
    subject,
    sentMailbox,
    sentUid,
    recipients,
    remindAt,
    sentAt: Date.parse(m.date),
    state: remindAt <= Date.now() ? 'due' : 'waiting',
    seen: false,
    announced: true,
  };
}

function sampleMail(subject, i) {
  const date = new Date(Date.now() - DAY * (i + 1)).toUTCString();
  const rawSourceBase64 = btoa(
    [
      'From: Paper House <' + ADDRESS + '>',
      'To: studio@sample.example',
      'Subject: ' + subject,
      'Message-ID: <sample-' + i + '@paper-house.example>',
      'Date: ' + date,
      'Content-Type: text/plain; charset=UTF-8',
      '',
      'The new paper samples are ready. Can we send the box to the studio on Thursday?',
    ].join('\r\n'),
  );
  return { date, subject, from: { name: 'Paper House', address: ADDRESS }, rawSourceBase64 };
}

function samples({ mail, backend }) {
  const rows = mail();
  const first = backend.accounts[0].id;
  const sent = rows.filter((m) => m.mailbox === 'Sent' && m.serverPresent);
  const due = sent.find((m) => m.accountId !== first) || sent[0];
  const waiting = sent.find((m) => m !== due);
  const now = Date.now();
  const history = [
    {
      accountId: first,
      address: 'daily@news.example',
      unsubscribedAt: now - DAY,
      method: 'one-click',
      status: 'ok',
    },
  ];
  const senders = backend.accounts.flatMap((a) => {
    const messages = rows.filter((m) => m.mailbox === 'INBOX' && m.accountId === a.id && m.from?.address);
    const m =
      messages.find((m) => /digest|notice|statement|report|updates|newsletter/i.test(m.subject)) ||
      messages[0];
    if (!m) return [];
    return [
      {
        accountId: a.id,
        address: m.from.address,
        name: m.from.name,
        mailbox: m.mailbox,
        count: messages.filter((row) => row.from.address === m.from.address).length,
        lastAt: Date.parse(m.date),
        method: 'one-click',
        listUnsubscribe: '<https://letters.example/unsubscribe>',
        listUnsubscribePost: 'List-Unsubscribe=One-Click',
      },
    ];
  });
  const deleted = ['Studio paper samples', 'November delivery receipt'].map((subject, i) => ({
    id: 'sample-deleted-' + i,
    accountId: first,
    mailbox: 'INBOX',
    deletedAt: now - 3600000 * (i + 1),
    row: sampleMail(subject, i),
  }));
  return {
    next: 1,
    deleted,
    history,
    senders,
    snoozes: [],
    followUps: [
      due && followUp(due, 'sample-due', now - 7200000),
      waiting && followUp(waiting, 'sample-waiting', now + DAY),
    ].filter(Boolean),
  };
}

export function settingsWorkflows(ctx, state = samples(ctx)) {
  const { backend, mail, saved, emit, rpc } = ctx;
  const invoke = (command, args) => backend.invoke(command, args);
  let timer;
  function schedule() {
    clearTimeout(timer);
    const next = Math.min(
      ...state.followUps.filter((r) => r.state === 'waiting').map((r) => r.remindAt),
      ...state.snoozes.filter((r) => r.state === 'snoozed').map((r) => r.wakeAt),
    );
    if (!Number.isFinite(next)) return;
    timer = setTimeout(() => tick(Date.now()), Math.min(2147483647, Math.max(0, next - Date.now())));
    timer.unref?.();
  }
  async function wake(row, woke) {
    if (!row) return null;
    const { accountId, snoozedMailbox, fromMailbox, messageId, id } = row;
    const m = mail().find(
      (m) =>
        m.accountId === accountId &&
        m.messageId === messageId &&
        m.mailbox === (snoozedMailbox || fromMailbox),
    );
    if (!m) {
      row.state = 'failed';
      emit('snooze', { id, state: row.state });
      return saved(row);
    }
    const uid = m.uid;
    if (snoozedMailbox)
      await invoke('imap_move_emails', {
        accountId,
        uids: [uid],
        sourceMailbox: snoozedMailbox,
        targetMailbox: fromMailbox,
      });
    if (woke)
      await invoke('imap_set_flags', {
        accountId,
        mailbox: fromMailbox,
        uid,
        flags: ['\\Seen'],
        action: 'remove',
      });
    state.snoozes = state.snoozes.filter((r) => r.id !== id);
    emit('snooze', { id, state: 'woken', woke });
    schedule();
    return saved({ ...row, state: 'woken' });
  }
  async function tick(at) {
    for (const row of state.followUps) {
      if (row.state !== 'waiting' || row.remindAt > at) continue;
      row.state = 'due';
      emit('follow-up', { id: row.id, state: row.state });
      saved();
    }
    for (const row of state.snoozes) if (row.state === 'snoozed' && row.wakeAt <= at) await wake(row, true);
    schedule();
  }
  schedule();

  async function sentReminder(p) {
    const reply = await rpc('compose.send', p);
    const m = mail().find(
      (m) =>
        m.accountId === (p.accountId || p.account?.id) &&
        m.messageId === reply.messageId &&
        m.mailbox === (p.sentMailbox || 'Sent'),
    );
    if (reply.success && m) {
      state.followUps.push(followUp(m, 'follow-' + state.next++, Date.now() + p.remindDays * DAY));
      schedule();
      saved();
    }
    return reply;
  }
  async function rememberDeleted(p) {
    const rows = mail().filter(
      (m) => m.accountId === p.accountId && m.mailbox === p.mailbox && p.uids.includes(m.uid),
    );
    const reply = await invoke('delete_queue.submit', p);
    for (const item of reply.landed) {
      const row = rows.find((m) => m.uid === item.uid);
      if (!row || item.kind !== 'deleted') continue;
      item.binId = 'deleted-' + state.next++;
      state.deleted.unshift({
        id: item.binId,
        ...where(row),
        row,
        deletedAt: Date.now(),
        trash: item.trash,
        trashUid: item.trashUid,
      });
    }
    return saved(reply);
  }
  function discard(ids) {
    const old = state.deleted.length;
    state.deleted = state.deleted.filter((d) => !ids.includes(d.id));
    return saved({ discarded: old - state.deleted.length });
  }
  // The baseline demo can restore only whole folders. Isolate a single
  // imported row for that operation, then move just it to its real destination.
  async function restoreCopy({ accountId, mailbox, row }, target) {
    const prior = mail().filter((m) => m.accountId === accountId);
    const uid = Math.max(820000, ...prior.map((m) => Number(m.uid) || 0)) + state.next++;
    const dest = { accountId, mailbox, uid };
    const existing =
      row.messageId && prior.find((m) => m.mailbox === mailbox && m.messageId === row.messageId);
    if (target === 'local') {
      const put = existing ? where(existing) : dest;
      await invoke('maildir_store', { ...put, rawSourceBase64: row.rawSourceBase64 });
      return put;
    }
    if (existing?.serverPresent) return where(existing);
    const stage = { accountId, mailbox: '__demo_restore_' + uid, uid };
    await invoke('maildir_store', { ...stage, rawSourceBase64: row.rawSourceBase64 });
    await invoke('start_restore', { accountId, folders: [stage.mailbox] });
    await invoke('maildir_delete', stage);
    await invoke('imap_move_emails', {
      accountId,
      sourceMailbox: stage.mailbox,
      targetMailbox: mailbox,
      uids: [uid],
    });
    return existing ? where(existing) : dest;
  }
  async function recover({ ids, target }) {
    const recovered = [];
    const failed = [];
    for (const id of ids) {
      const d = state.deleted.find((d) => d.id === id);
      if (!d) {
        failed.push({ id, error: 'deletedBin.recoverFailed' });
        continue;
      }
      let restored;
      if (target === 'server' && d.trash) {
        const reply = await invoke('messages.restore', {
          items: [{ ...where(d), trash: d.trash, trashUid: d.trashUid }],
        });
        const item = reply.restored[0];
        if (item) {
          const moved = mail().find(
            (m) =>
              m.accountId === d.accountId &&
              m.mailbox === d.mailbox &&
              m.messageId === d.row.messageId &&
              m.serverPresent,
          );
          restored = moved ? where(moved) : { ...where(d), uid: item.newUid };
        }
      }
      recovered.push(restored || (await restoreCopy(d, target)));
      discard([id]);
    }
    return { recovered, failed };
  }
  async function undoDelete({ items }) {
    const restored = [],
      failed = [];
    for (const item of items) {
      if (item.binId && state.deleted.some((d) => d.id === item.binId)) {
        const r = await recover({ ids: [item.binId], target: 'server' });
        if (r.recovered.length) restored.push({ ...where(item), newUid: r.recovered[0].uid });
        else failed.push(...r.failed);
      } else {
        const r = await invoke('messages.restore', { items: [item] });
        restored.push(...r.restored);
        failed.push(...r.failed);
      }
    }
    return { restored, failed };
  }
  function handle(method, p) {
    const byAccount = (row) => !p.accountId || row.accountId === p.accountId;
    switch (method) {
      case 'bulk.status':
      case 'bulk.start':
      case 'bulk.resume':
      case 'bulk.cancel':
      case 'bulk.discard':
        return invoke(method, p);
      case 'unsubscribe.senders':
        return state.senders.filter(byAccount);
      case 'unsubscribe.history':
        return state.history.filter(byAccount);
      case 'unsubscribe': {
        const item = {
          accountId: p.accountId,
          address: p.sender,
          unsubscribedAt: Date.now(),
          method: 'one-click',
          status: 'ok',
        };
        state.history.unshift(item);
        state.senders = state.senders.filter((s) => !byAccount(s) || s.address !== p.sender);
        return saved(item);
      }
      case 'delete_queue.submit':
        if (p.bin !== false) return rememberDeleted(p);
        break;
      case 'deleted.list':
        return state.deleted.filter(byAccount);
      case 'deleted.discard':
        return discard(p.ids);
      case 'deleted.recover':
        return recover(p);
      case 'messages.restore':
        return undoDelete(p);
      case 'messages.put_back':
        return Promise.all(
          p.items.map(async (item) => {
            const row = mail().find((m) => same(item, m));
            if (!row) throw new Error('deletedBin.recoverFailed');
            const result = await restoreCopy({ ...item, row }, 'server');
            return { ...where(item), newUid: result.uid };
          }),
        ).then((restored) => saved({ restored, failed: [] }));
      case 'snooze.ensure_folder':
        return invoke('imap_create_mailbox', { accountId: p.account.id, path: 'Snoozed' }).then(
          () => 'Snoozed',
        );
      case 'snooze.list':
        return state.snoozes.filter(byAccount);
      case 'snooze.create': {
        const row = { ...p, id: 'snooze-' + state.next++, state: 'snoozed', fromMailbox: p.mailbox };
        state.snoozes.push(row);
        schedule();
        return saved(row);
      }
      case 'snooze.cancel':
        return wake(
          state.snoozes.find((r) => r.id === p.id),
          false,
        );
      case 'scheduled.demo_tick':
        return tick(p.at).then(() => rpc(method, p));
      case 'compose.send':
        if (p.remindDays > 0) return sentReminder(p);
        break;
      case 'follow_up.list':
        return state.followUps.filter(byAccount);
      case 'follow_up.create': {
        const row = { ...p, id: 'follow-' + state.next++, state: 'waiting', announced: true, seen: false };
        state.followUps.push(row);
        schedule();
        return saved(row);
      }
      case 'follow_up.mark_seen':
      case 'follow_up.mark_announced': {
        const row = state.followUps.find((r) => r.id === p.id);
        if (row)
          Object.assign(row, method === 'follow_up.mark_seen' ? { seen: p.seen } : { announced: true });
        return saved();
      }
      case 'follow_up.dismiss':
        state.followUps = state.followUps.filter((r) => r.id !== p.id);
        emit('follow-up', { id: p.id, state: 'dismissed' });
        schedule();
        return saved();
    }
  }
  return { state, handle, stop: () => clearTimeout(timer) };
}
