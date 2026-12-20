// The phone keeps a local window of server mail. A row outside the window
// remains on the sample server, and changing the window never changes the vault.
const DAY = 86400000;
export const intervals = { '1m': 30, '3m': 90, '6m': 180, '12m': 365, all: Infinity };
const since = (days, now) => Math.max(0, Math.floor(now / DAY - days) * DAY);

export function windowFor(settings, id, premium = true, now = Date.now()) {
  const selected = settings.demoOfflineWindows?.[id];
  const window = settings.fetchMode === 'hoarder' ? 'all' : intervals[selected] ? selected : '3m';
  const lapsed = window === 'all' && !premium;
  // A lapsed subscription stops fetching older mail, but keeps previous copies.
  const keep = since(intervals[window], now);
  const target = lapsed ? since(90, now) : keep;
  const previous = settings.demoOfflineSince?.[id] ?? since(30, now);
  const job = settings.demoOfflineDownload;
  const finished = job && job.ends <= now && job.targets?.[id] != null;
  const downloaded = finished ? Math.min(previous, job.targets[id]) : previous;
  return { window, lapsed, target, loaded: Math.max(keep, downloaded) };
}

const accountOf = (row) => row.accountId ?? row._accountId;
// Index Only releases the full copies, keeping a searchable document for
// each downloaded header. Callers use the originals to build the search text.
export function offlineIndexRows(messages, settings = {}, premium = true, now = Date.now()) {
  if (settings.fetchMode === 'onDemand') return [];
  const cache = new Map();
  return messages.filter((row) => {
    const id = accountOf(row);
    if (!cache.has(id)) cache.set(id, windowFor(settings, id, premium, now).loaded);
    // Keep references and stable message IDs so search can match the original rows.
    return row.serverPresent !== false && Date.parse(row.date) >= cache.get(id);
  });
}
export function offlineMail(messages, settings = {}, premium = true, now = Date.now()) {
  if (settings.fetchMode === 'indexOnly') return [];
  return offlineIndexRows(messages, settings, premium, now);
}

// Keep saved ranges and preferences, but no copies or running jobs. A manual
// download releases the hold and starts filling each account's range again.
export function clearOfflineCache(accounts) {
  return {
    demoOfflineSince: Object.fromEntries(
      accounts.map((account) => [account.id ?? account, Number.MAX_SAFE_INTEGER]),
    ),
    demoOfflineDownload: null,
    demoOfflineIndexEnd: null,
    demoOfflineCleared: true,
  };
}

function sum(rows, size) {
  return rows.reduce((total, row) => total + size(row), 0);
}
// Text / Office mirror src-mobile-engine/src/search_attach.rs. Image text
// comes only from the demo's annotated sample. Never inspect a user file.
function attachmentBytes(row, searchable = false, images = false) {
  return sum(row.attachments || [], (part) => {
    const type = part.contentType || part.mimeType || '';
    const name = part.filename || part.name || '';
    if (searchable && /^image\//i.test(type)) return images ? size(part.demoRecognizedText) : 0;
    const readable =
      /^text\/|officedocument/i.test(type) || /\.(csv|ics|md|markdown|html?|txt|docx|xlsx|pptx)$/i.test(name);
    return searchable && !readable ? 0 : Number(part.size) || 0;
  });
}
const bytes = new TextEncoder();
const size = (text) => bytes.encode(text || '').length;

export function offlineStats(messages, accounts, settings, premium, now) {
  // The Free and empty test profiles keep the unused fixture accounts in
  // the backend so they can be added later. Count only configured accounts.
  const configured = new Set(accounts.map(({ id }) => id));
  const rows = offlineIndexRows(messages, settings, premium, now).filter((row) =>
    configured.has(accountOf(row)),
  );
  const indexOnly = settings.fetchMode === 'indexOnly';
  const imageText = settings.searchIndexImageText !== false;
  const indexSize = (row) =>
    size(row.subject) +
    size(row.from?.address) +
    (settings.searchIndexBodies !== false ? size(row.text) : 0) +
    (premium && settings.searchIndexAttachments !== false ? attachmentBytes(row, true, imageText) : 0);
  const entries = accounts.map(({ id, name, displayName, email }) => {
    const policy = windowFor(settings, id, premium, now);
    const local = rows.filter((row) => accountOf(row) === id);
    const count =
      settings.fetchMode === 'onDemand'
        ? 0
        : messages.filter(
            (row) =>
              accountOf(row) === id &&
              row.serverPresent !== false &&
              Date.parse(row.date) >= Math.min(policy.loaded, policy.target),
          ).length;
    return {
      id,
      label: displayName || name || email || id,
      ...policy,
      count,
      offline: indexOnly ? 0 : local.length,
      indexed: local.length,
      bytes: sum(
        local,
        indexOnly ? indexSize : (row) => size(row.rawSource || row.text) + attachmentBytes(row),
      ),
    };
  });
  // The byte count is a projection from the actual fixture contents, not a
  // measurement of the browser cache or an on-device full text database.
  const total = indexOnly ? 0 : rows.length;
  const indexBytes = sum(rows, indexSize);
  return {
    entries,
    total,
    indexTotal: rows.length,
    indexBytes,
    totalBytes: sum(entries, (entry) => entry.bytes),
  };
}

// After a reload, a completed download is effective even before the settings
// screen reopens. Fold its result into each account's saved range on the next edit.
export function finishDownload(settings, accounts, premium, now = Date.now()) {
  const demoOfflineSince = Object.fromEntries(
    accounts.map(({ id }) => [id, windowFor(settings, id, premium, now).loaded]),
  );
  return { demoOfflineSince, demoOfflineDownload: null };
}
