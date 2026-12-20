// Treat attachment selection as a single download. No OS paths are requested.
export async function exportJob(backend, { method, params }) {
  const { jobId, destDir, indices } = params;
  const view = method === 'views.export_attachments';
  const emit = (payload) =>
    backend.invoke('demo_emit_event', {
      event: 'attachment-export-progress',
      payload: { jobId, ...payload },
    });
  try {
    const targets =
      (view
        ? params.messages ||
          (
            await backend.invoke('daemon_rpc', {
              method: 'views.evaluate',
              params: { ...params, members: true },
            })
          ).members
        : [params]) || [];
    const records = backend.snapshot().messages;
    const files = [];
    let skipped = 0;
    for (const target of targets) {
      const m = records.find(
        (r) => r.accountId === target.accountId && r.mailbox === target.mailbox && r.uid === target.uid,
      );
      if (!m) {
        skipped++;
        continue;
      }
      for (const [i, attachment] of m.attachments.entries()) {
        if (indices && !indices.includes(i)) continue;
        if (!attachment.content) {
          skipped++;
          continue;
        }
        const name = String(attachment.filename || attachment.name || 'Attachment')
          .split(/[\\/]/)
          .pop()
          .replace(/[^a-zA-Z0-9._ -]/g, '_');
        files.push({ name: files.length + 1 + '-' + name, content: attachment.content });
      }
    }
    if (files.length) {
      const { default: JSZip } = await import('jszip');
      const archive = new JSZip();
      for (const [i, { name, content }] of files.entries()) {
        archive.file(name, content.replace(/^data:.*?;base64,/, ''), { base64: true });
        await emit({ done: i + 1, total: files.length });
      }
      const url = URL.createObjectURL(await archive.generateAsync({ type: 'blob' }));
      const link = document.createElement('a');
      link.download = 'MailVault-sample-attachments.zip';
      link.href = url;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    }
    await emit({
      finished: true,
      result: {
        dir: destDir || 'browser-downloads',
        files: view ? files.length : files.map((f) => f.name),
        skipped,
      },
    });
  } catch (error) {
    await emit({ finished: true, error: String(error.message || error) });
  }
}
