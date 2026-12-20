import { searchDemoMail } from '../../src/demo/aria/mailSearch.js';
import { hotelCard } from './hotelCard.js';
import { offlineIndexRows } from './mobileOffline.js';

// The phone engine indexes text. The demo also supplies precomputed image text.
const directions = 'Follow the cobblestone path through the courtyard to reception.';
const walkingGuide = {
  filename: 'directions.txt',
  contentType: 'text/plain',
  content: btoa(directions),
  size: directions.length,
};

export function withDirections(message) {
  if (
    !globalThis.__MV_PHONE__ ||
    message.from?.address !== 'stay@harbourhouse.example' ||
    message.subject !== 'Check-in and luggage storage'
  )
    return message;
  const attachments = [...(message.attachments || [])];
  for (const part of [walkingGuide, hotelCard()]) {
    if (part && !attachments.some((existing) => existing.filename === part.filename)) attachments.push(part);
  }
  return { ...message, hasAttachments: true, attachments };
}

function attachmentText(file, images) {
  if (images && file.contentType?.startsWith('image/')) return file.demoRecognizedText || '';
  if (!file.contentType?.startsWith('text/') || !file.content) return '';
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(file.content), (c) => c.charCodeAt(0)));
  } catch {
    return '';
  }
}

// Keep the index separate from the original mail. A search result should
// still open the whole message when indexing its body has been switched off.
export async function phoneIndex(backend, rows) {
  const saved = JSON.parse(await backend.invoke('read_settings_json'));
  const settings = saved?.['mailvault-settings']?.state ?? {};
  const premium = (settings.billingProfile ?? globalThis.__MV_BILLING__)?.premiumAccess !== false;
  const attachments = premium && settings.searchIndexAttachments !== false;
  const connected = new Set((await backend.invoke('accounts.list')).accounts.map((a) => a.id));
  const indexed = new Map();
  for (const row of offlineIndexRows(rows, settings, premium)) {
    if (!connected.has(row.accountId)) continue;
    const text = [
      settings.searchIndexBodies !== false ? row.text : '',
      ...(attachments
        ? (row.attachments || []).map((file) => attachmentText(file, settings.searchIndexImageText !== false))
        : []),
    ].join(' ');
    indexed.set(row, { ...row, vaultPresent: true, text });
  }
  return indexed;
}

// One unit of work per account and folder, shared by local and server search.
// Each batch waits for its own simulated mailbox reads. A later search can
// cancel remaining batches without leaking an old result into the new list.
const running = new WeakMap();
export function cancelPhoneSearch(backend, searchId) {
  running.get(backend)?.delete(searchId);
}

export async function phoneSearch(backend, request) {
  const { searchId, location } = request;
  if (!running.has(backend)) running.set(backend, new Set());
  const jobs = running.get(backend);
  jobs.add(searchId);
  try {
    const rows = backend.snapshot().messages;
    const local = location !== 'server';
    const server = location !== 'local';
    const index = local ? await phoneIndex(backend, rows) : new Map();
    const targets = new Map(request.targets.map((t) => [t.accountId, t]));
    const work = new Map();
    for (const row of rows) {
      const t = targets.get(row.accountId);
      if (!t) continue;
      const inScope = !t.localMailboxes || t.localMailboxes.includes(row.mailbox);
      const remote =
        server && row.serverPresent && (t.account ? t.serverMailboxes.includes(row.mailbox) : inScope);
      const cached = inScope && index.get(row);
      if (!remote && !cached) continue;
      const key = JSON.stringify([row.accountId, row.mailbox]);
      if (!work.has(key)) work.set(key, { original: new Map(), offline: [], remote: [] });
      const folder = work.get(key);
      folder.original.set(row.uid, row);
      if (cached) folder.offline.push(cached);
      if (remote) folder.remote.push(row);
    }
    const limit = Math.max(1, Math.min(5, Math.trunc(request.concurrency) || 3));
    const groups = [...work.values()];
    const hits = [];
    let localSearched = 0,
      serverSearched = 0,
      sequence = 0,
      localMs = 0,
      serverMs = 0;
    const search = async ({ original, offline, remote }) => {
      if (typeof window !== 'undefined') await new Promise((resolve) => setTimeout(resolve, 18));
      const matched = new Map();
      if (remote.length) {
        const part = searchDemoMail(remote, { ...request, location: 'server' });
        serverSearched += part.serverSearched;
        serverMs += part.serverMs;
        for (const row of part.rows) matched.set(row.uid, row);
      }
      if (offline.length) {
        const part = searchDemoMail(offline, { ...request, location: 'local' });
        localSearched += part.localSearched;
        localMs += part.localMs;
        for (const match of part.rows) {
          const row = original.get(match.uid);
          matched.set(row.uid, { ...row, source: 'local', isArchived: row.vaultPresent });
        }
      }
      return [...matched.values()];
    };
    const emit = (frame) =>
      backend.invoke('demo_emit_event', {
        event: 'mail-search-progress',
        payload: { searchId, sequence: ++sequence, ...frame },
      });
    for (let i = 0; i < groups.length; i += limit) {
      if (!jobs.has(searchId)) return;
      const batch = groups.slice(i, i + limit);
      const matches = await Promise.all(batch.map(search));
      if (!jobs.has(searchId)) return;
      hits.push(...matches.flat());
      if (i + batch.length < groups.length)
        await emit({ terminal: false, completed: i + batch.length, total: groups.length, rows: [] });
    }
    if (!jobs.has(searchId)) return;
    return emit({
      terminal: true,
      rows: hits,
      mobileBatches: { mailboxes: groups.length, count: Math.ceil(groups.length / limit), limit },
      ...(local && { localSearched, localMs }),
      ...(server && { serverSearched, serverMs }),
    });
  } finally {
    jobs.delete(searchId);
  }
}
