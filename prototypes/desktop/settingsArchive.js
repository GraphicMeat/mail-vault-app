// The setup, progress panel and vault use the same in-browser messages.
// The mock keeps only identifiers for the sample backup drive.
export function settingsArchive({ backend, mail, saved, emit }, state) {
  const jobs = (state.archiveJobs ??= {});
  const copies = (state.archiveCopies ??= []);
  const timers = new Map();
  const rows = (id) => mail().filter((m) => m.accountId === id && m.serverPresent);
  const bytes = (m) => Number(m.size) || m.rawSource?.length || 0;
  const total = (a) => a.reduce((n, m) => n + bytes(m), 0);
  const year = (m) => new Date(m.date).getFullYear();
  function select({ accountId, folders, dates }) {
    const source = rows(accountId);
    const available = source.filter((m) => folders.includes(m.mailbox));
    const matches = (m) => {
      if (dates.kind === 'years') return dates.years.includes(year(m));
      const date = Date.parse(m.date);
      return (
        (dates.sinceMs == null || date >= dates.sinceMs) && (dates.beforeMs == null || date < dates.beforeMs)
      );
    };
    const filtered = source.filter(matches);
    const selected = available.filter(matches);
    const stats = (a) => ({ count: a.length, bytes: total(a) });
    return {
      selected,
      summary: {
        provider: 'imap',
        canDelete: true,
        canEmpty: true,
        warnings: [],
        folders: [...new Set(source.map((m) => m.mailbox))].map((path) => {
          const a = filtered.filter((m) => m.mailbox === path);
          return {
            path,
            name: path,
            role: path === 'Trash' ? 'trash' : 'normal',
            ...stats(a),
            alreadyArchived: a.filter((m) => m.vaultPresent).length,
            alreadyOnDrive: a.filter((m) => copies.includes(m.id)).length,
          };
        }),
        years: [...new Set(available.map(year))]
          .sort()
          .map((y) => ({ year: y, ...stats(available.filter((m) => year(m) === y)) })),
        total: {
          ...stats(selected),
          uniqueMessages: selected.length,
          toDownloadBytes: total(selected.filter((m) => !m.vaultPresent)),
        },
        estimate: { days: null, dailyLimitBytes: null },
      },
    };
  }
  function report(job, status, finished = false) {
    job.status = { state: status };
    job.finished = finished;
    job.updatedMs = Date.now();
    if (finished) job.outcome = status;
    emit('abd-progress', job);
    saved();
    if (status === 'running') schedule(job);
    return { status: job.status };
  }
  function schedule(job) {
    const id = job.accountId;
    clearTimeout(timers.get(id));
    const timer = setTimeout(async () => {
      if (job.status.state !== 'running') return;
      try {
        const { counts, targets } = job;
        const batch = Math.ceil(targets.length / 5);
        // Verify by UID and message ID before any server change.
        for (const target of targets.slice(counts.stored, counts.stored + batch)) {
          const { uid, mailbox, messageId } = target;
          const request = { accountId: id, mailbox, uids: [uid] };
          await backend.invoke('archive_emails', request);
          const { verified } = await backend.invoke('verify_archived_emails', {
            ...request,
            expectedIds: { [uid]: messageId },
          });
          counts.stored++;
          if (!verified.includes(uid)) {
            counts.kept++;
            counts.keptByReason.vault_mismatch = counts.kept;
            continue;
          }
          target.verified = true;
          counts.vaultVerified++;
          if (job.mode === 'archive_backup_delete') {
            if (!copies.includes(target.id)) copies.push(target.id);
            counts.onDrive++;
          }
        }
        if (job.timing === 'as_saved' || counts.stored === targets.length) {
          for (const target of targets.filter((t) => t.verified && !t.removed)) {
            const empty = job.deleteMode === 'move_to_trash_and_empty';
            await backend.invoke('imap_delete_email', {
              accountId: id,
              mailbox: target.mailbox,
              uid: target.uid,
              mode: empty ? 'permanent' : 'trash',
            });
            target.removed = true;
            counts.deleted++;
            if (empty) counts.emptied++;
          }
        }
        const done = counts.stored === targets.length;
        report(job, done ? 'completed' : 'running', done);
      } catch (error) {
        job.error = error.message;
        report(job, 'failed', true);
      }
    }, 550);
    timer.unref?.();
    timers.set(id, timer);
  }
  for (const old of Object.values(jobs)) if (old.status.state === 'running') schedule(old);
  function handle(method, data) {
    const p = data.params || data;
    const { accountId, previewId, mode, timing, deleteMode } = p;
    const job = jobs[accountId];
    switch (method) {
      case 'export_backup':
        return exportSample(
          mail().filter((m) => m.vaultPresent),
          emit,
        );
      case 'abd.preview':
        emit('abd-preview', { accountId, previewId, state: 'ready', listed: rows(accountId).length });
        return { ok: true };
      case 'abd_summarize':
        return { previewId, ...select(p).summary };
      case 'abd_start': {
        if (!p.confirmed || (job && !job.finished)) throw new Error('Review your selection before starting.');
        const targets = select(p).selected.map(({ uid, mailbox, messageId, id }) => ({
          uid,
          mailbox,
          messageId,
          id,
        }));
        if (!targets.length) throw new Error('E_ABD_PREVIEW_EXPIRED: Review your selection.');
        if (mode === 'archive_backup_delete' && !backend.exportState().externalBackupPath)
          throw new Error('Choose a sample backup folder.');
        const next = (jobs[accountId] = {
          accountId,
          jobId: 'sample-' + Date.now(),
          mode,
          timing,
          deleteMode,
          targets,
          counts: {
            scoped: targets.length,
            stored: 0,
            vaultVerified: 0,
            onDrive: 0,
            deleted: 0,
            emptied: 0,
            kept: 0,
            keptByReason: {},
          },
        });
        report(next, 'running');
        return { jobId: next.jobId };
      }
      case 'abd.status':
        return { jobs: accountId ? (job ? [job] : []) : Object.values(jobs) };
      case 'abd.dismiss':
        if (job?.finished) delete jobs[accountId];
        return saved({ ok: true });
      case 'abd_attach':
        return { attached: true };
      case 'abd.pause':
      case 'abd.resume':
      case 'abd.cancel':
        if (!job || job.finished) return { status: job?.status };
        if (method === 'abd.cancel') return report(job, 'cancelled', true);
        return report(job, method === 'abd.pause' ? 'paused' : 'running');
    }
  }
  return { handle, stop: () => timers.forEach((timer) => clearTimeout(timer)) };
}

// Use a real browser download containing the same fictional vault records
// shown by Settings. No paths, stored passwords or private keys are exported.
async function exportSample(rows, emit) {
  const { default: JSZip } = await import('jszip');
  const zip = new JSZip();
  const manifest = rows.map(({ accountId, mailbox, uid, subject, date }) => ({
    accountId,
    mailbox,
    uid,
    subject,
    date,
  }));
  zip.file(
    'manifest.json',
    JSON.stringify({ format: 'mailvault-browser-demo', messages: manifest }, null, 2),
  );
  rows.forEach((m, i) => {
    if (m.rawSourceBase64) zip.file('messages/' + i + '.eml', m.rawSourceBase64, { base64: true });
    else zip.file('messages/' + i + '.eml', m.rawSource || '');
  });
  const blob = await zip.generateAsync({ type: 'blob' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'mailvault-demo-backup.zip';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  emit('export-progress', { total: rows.length, completed: rows.length, active: false });
  return {
    success: true,
    simulated: true,
    emailCount: rows.length,
    accountCount: new Set(rows.map((m) => m.accountId)).size,
  };
}
