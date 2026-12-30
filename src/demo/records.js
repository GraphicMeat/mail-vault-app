// The records archive (`backup.records.*`) of the demo: state in memory, jobs that end at once.
export function createDemoRecords({ emit, now, rowsOf }) {
  const archives = {};
  const rows = id => rowsOf(id).map((row, i) => ({ folder: row.mailbox, uid: row.uid, line: i + 3, date: new Date(row.date || now()).toISOString().slice(0, 10), from: row.from?.address || '', to: '', subject: row.subject || '' }));
  const log = (a, event) => a.log.push({ n: a.log.length + 1, at: new Date(now()).toISOString(), ...event });
  const view = id => {
    const a = archives[id];
    if (!a) return { available: true, on: false };
    const mails = a.settled ? rows(id) : [];
    return { available: true, on: true, locked: false, open: a.password, password: a.password, report: a.report, keeping: a.keeping, settled: a.settled, years: a.years,
      folderYears: a.folderYears, hold: a.hold, mails: mails.length, folders: [...new Set(mails.map(r => r.folder))].sort(), expired: 0, plainLeft: 0,
      stamping: a.stamping, stampedAt: null, lines: a.log.length };
  };
  const changes = {
    keep: (a, c) => { a.keeping = c.on; log(a, { event: 'keeping', on: c.on }); },
    period: (a, c) => {
      if (!c.folder) a.years = c.years || 0;
      else if (c.years == null) delete a.folderYears[c.folder];
      else a.folderYears[c.folder] = c.years;
      log(a, { event: 'period', folder: c.folder, years: c.years });
    },
    hold: (a, c) => { a.hold = c.on ? c.reason : null; log(a, { event: 'hold', on: c.on, reason: c.reason || '' }); },
    stamping: (a, c) => { a.stamping = c.on; log(a, { event: 'stamping', on: c.on }); },
    code: a => log(a, { event: 'sealed' }),
    password: a => { a.password = true; log(a, { event: 'password' }); },
    changePassword: a => log(a, { event: 'password' }),
    unlock: () => {}, lock: () => {},
  };
  const work = {
    settle: (id, a) => { for (const r of rows(id)) log(a, { event: 'found', folder: r.folder, uid: r.uid }); a.settled = true; log(a, { event: 'complete' }); return { mails: rows(id).length }; },
    check: (id, a) => {
      const n = rows(id).length;
      log(a, { event: 'checked', files: n, changed: 0, missing: 0, unknown: 0, log_ok: true });
      return (a.report = { good: true, at: new Date(now()).toISOString(), lines: a.log.length, faults: [], seals: { right: 0, unchecked: a.log.length }, badStamps: 0, files: n, unchanged: n, changed: [], missing: [], unknown: [], unreadable: [], found: n, head: 'demo' });
    },
    list: (id, a, { filter }) => ({ rows: rows(id).filter(r => (!filter.from || r.date >= filter.from) && (!filter.to || r.date <= filter.to)
      && (!filter.folders.length || filter.folders.includes(r.folder))
      && filter.words.toLowerCase().split(/\s+/).every(w => `${r.from} ${r.subject}`.toLowerCase().includes(w))) }),
    export: (id, a, { lines }) => { log(a, { event: 'exported', mails: lines.length }); return { mails: lines.length }; },
    delete: () => ({ mails: 0 }),
  };
  return {
    code: () => 'DEM0-C0DE-DEM0-C0DE-DEM0-C0DE-DEM0-7KQ2',
    call(method, p) {
      const id = p.accountId;
      if (method.endsWith('.get')) return view(id);
      if (method.endsWith('.expired')) return { rows: [] };
      if (method.endsWith('.log')) {
        const { events = [], from, to } = p.filter || {};
        const found = archives[id].log.filter(l => (!events.length || events.includes(l.event)) && (!from || l.at.slice(0, 10) >= from) && (!to || l.at.slice(0, 10) <= to)).reverse();
        return p.table ? { table: found.map(l => `${l.n},${l.at},${l.event}`).join('\r\n') } : { total: found.length, rows: found.slice(p.offset, p.offset + p.limit) };
      }
      const c = p.change;
      if (c.do === 'enable') {
        archives[id] = { keeping: true, settled: false, years: 0, folderYears: {}, hold: null, stamping: false, password: false, report: null, log: [] };
        log(archives[id], { event: 'opened' });
      } else changes[c.do](archives[id], c);
      return view(id);
    },
    start({ accountId, jobId, work: w }) {
      setTimeout(() => emit('records-progress', { jobId, accountId, kind: w.kind, finished: true, result: work[w.kind](accountId, archives[accountId], w) }), 50);
      return { jobId };
    },
  };
}
