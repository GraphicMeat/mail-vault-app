import * as api from './api';
import * as db from './db';
import { hasValidCredentials } from './authUtils';
import { syncNow, waitForSync, toSyncAccount } from './syncService';
import { getDaemonHealth } from './transport';
import { useMailStore } from '../stores/mailStore';
import { useSettingsStore } from '../stores/settingsStore';
import { isGraphAccount, storageKeyOf } from './graphConfig';
import { listGraphMessages } from './cacheManager';
import { adoptGraphFolderKeysFromListing } from './workflows/adoptGraphFolderKeys';
import { setArchivedGroup } from '../stores/slices/messageListSlice';
import { spansMailboxes, sameMessage, vaultKeys, vaultUids } from '../stores/slices/unifiedHelpers';
import { _pruneIfGone } from './workflows/messageMutations';
import { readArchivedRows } from './workflows/readArchivedRows';

export { hasValidCredentials };

/** Slack after the daemon's UTC midnight before the first fetch of a new day. */
const LIMIT_RESUME_MARGIN_MS = 5000;

/**
 * The two fields the content phase ever reads off a loaded header set.
 *
 * `EmailPipelineManager._getUncachedUids` asks each row for its uid and
 * whether its date falls inside the local-cache window, and nothing else
 * touches `_lastLoadedEmails`. Keeping whole rows meant a second full copy of
 * the mailbox lived in the webview for as long as the body phase ran, beside
 * the store's own list — measured at roughly 3.4 KB a header, so tens of MB on
 * a five-figure mailbox, and for the ACTIVE account not even read (its queue is
 * built from the store's rows instead).
 *
 * `date || internalDate` is collapsed here rather than at the reader so the
 * projection keeps the fallback the reader used to do itself.
 */
const contentQueueRows = (emails) => (emails || []).map((e) => ({ uid: e.uid, date: e.date || e.internalDate }));

/**
 * Manages the complete background loading pipeline for a single account:
 *   Phase 1 — load and cache INBOX headers (paginated)
 *   Phase 2 — download email bodies (.eml) with configurable concurrency
 *
 * Supports both IMAP and Graph API transports — Graph accounts are detected
 * via `account.oauth2Transport === 'graph'` and use Graph API equivalents.
 */
export class AccountPipeline {
  constructor(account, options = {}) {
    this.account = account;
    this.accountId = account.id;
    this.concurrency = options.concurrency || 3;
    this.onProgress = options.onProgress || (() => {});
    this.onComplete = options.onComplete || (() => {});
    // Fired when a sync that landed after the paint brought new headers in.
    this.onHeadersRefreshed = options.onHeadersRefreshed || (() => {});
    this.onError = options.onError || (() => {});

    this._queue = [];
    this._retryQueue = [];
    this._retryTimer = null;
    this._retryDelay = 3000;
    // Armed while the account's daily download limit is spent: the download-
    // ahead pass sleeps until the next UTC day (see `_pauseForLimit`).
    this._limitTimer = null;
    // The mailbox the sleeping queue belongs to: a uid names a message only
    // inside one mailbox, so the wake-up runs the queue there.
    this._limitMailbox = null;
    this._activeSlots = 0;
    this._completed = 0;
    this._total = 0;
    this._phase = 'idle'; // 'idle' | 'headers' | 'content' | 'done'
    this._destroyed = false;
    this._paused = false;
    this._lastLoadedEmails = null; // {uid, date} rows for the content phase — see contentQueueRows
    this._graphIdMap = null; // Map<uid, graphMessageId> for Graph content caching
  }

  get state() {
    return {
      phase: this._phase,
      queued: this._queue.length,
      completed: this._completed,
      total: this._total,
      failed: this._retryQueue.length,
      isRunning: this._phase === 'headers' || this._phase === 'content'
    };
  }

  /**
   * Phase 1: Load all headers for this account and write to disk cache.
   * Does NOT modify Zustand active-account state — purely warms headers.json.
   * Supports both IMAP (paginated fetch) and Graph API (skip-based pagination).
   */
  async loadHeaders(mailbox = 'INBOX', { window = false } = {}) {
    if (this._destroyed || !hasValidCredentials(this.account)) return;

    this._phase = 'headers';
    this.onProgress(this.state);

    try {
      if (window) {
        // A folder that can hold tens of thousands of rows (Sent): the daemon
        // syncs it, page one is listed, and nothing reads the cache or pages the
        // folder here. The store reads the window it shows.
        await this._refreshWindowOnly(mailbox);
      } else if (isGraphAccount(this.account)) {
        await this._loadHeadersGraph(mailbox);
      } else {
        await this._loadHeadersImap(mailbox);
      }
    } catch (e) {
      console.warn(`[Pipeline:${this.account.email}] Header load failed:`, e.message);
      this.onError(e);
    }

    if (!this._destroyed) {
      this._phase = 'idle';
      this.onProgress(this.state);
    }
  }

  /**
   * Refresh one big folder without reading it: the daemon's delta sync (IMAP and
   * JMAP), or page one from the provider (Graph, or no daemon). Touches neither
   * `_lastLoadedEmails` (the content queue is the INBOX's) nor the whole cache.
   */
  async _refreshWindowOnly(mailbox) {
    if (isGraphAccount(this.account)) {
      await this._loadHeadersGraph(mailbox, { firstPageOnly: true });
      return;
    }
    if (getDaemonHealth().alive) {
      try {
        const { ticket } = await syncNow(toSyncAccount(this.account, this.accountId), mailbox);
        if (this._destroyed) return;
        await waitForSync(ticket, 30000);
        return;
      } catch (e) {
        console.warn(`[Pipeline:${this.account.email}] Daemon header sync failed for ${mailbox}:`, e.message);
      }
    }
    const result = await api.fetchEmails(this.account, mailbox, 1);
    if (result?.emails?.length > 0 && !this._destroyed) {
      await db.saveEmailHeaders(this.accountId, mailbox, result.emails, result.hasMore ? null : result.total);
    }
  }

  /** IMAP header loading — daemon delta sync, falling back to server pagination. */
  async _loadHeadersImap(mailbox) {
    if (await this._loadHeadersViaDaemon(mailbox)) return;

    console.log(`[Pipeline:${this.account.email}] Loading headers for ${mailbox}...`);
    const allEmails = [];
    let page = 1;
    let hasMore = true;
    let total = 0;

    while (hasMore && !this._destroyed && !this._paused) {
      const result = await api.fetchEmails(this.account, mailbox, page);
      allEmails.push(...result.emails);
      total = result.total;
      hasMore = result.hasMore;
      page++;
      if (hasMore) await new Promise(r => setTimeout(r, 0));
    }

    if (allEmails.length > 0 && !this._destroyed) {
      await db.saveEmailHeaders(this.accountId, mailbox, allEmails, total);
      this._lastLoadedEmails = contentQueueRows(allEmails);
      console.log(`[Pipeline:${this.account.email}] Cached ${allEmails.length}/${total} headers`);
    }
  }

  /**
   * Delta-sync this mailbox through the daemon and read back what it cached.
   *
   * The pagination path below downloads EVERY page of the mailbox from the
   * server, with no cache or delta awareness — and it runs for every non-active
   * account at launch (INBOX + Sent), plus the active account's Sent folder. On
   * a 15k mailbox that is the whole mailbox re-fetched on every app start. The
   * daemon already knows how to sync incrementally and fills a partly-cached
   * mailbox in the background, so ask it instead and read the sidecars.
   *
   * Returns false when the daemon can't serve this (not running, no cache
   * written) so the caller falls back to pagination.
   */
  async _loadHeadersViaDaemon(mailbox) {
    if (!getDaemonHealth().alive || this._destroyed) return false;

    try {
      const account = this.account;

      // One builder for the account shape the daemon deserializes — this was a
      // third hand-written copy of it, and it carried the same omission the
      // other two did (no `imapSecurity`, so a STARTTLS account was dialled as
      // implicit TLS).
      const { ticket } = await syncNow(toSyncAccount(account, this.accountId), mailbox);
      if (this._destroyed) return false;

      // Warm cache: paint what the daemon already has and let the sync land later.
      const warm = await this._readDaemonCache(mailbox);
      if (warm) {
        this._lastLoadedEmails = contentQueueRows(warm.emails);
        console.log(
          `[Pipeline:${this.account.email}] ${mailbox}: ${warm.emails.length}/${warm.totalEmails ?? '?'} headers from daemon cache`
        );
        this._reloadWhenSynced(ticket, mailbox);
        return true;
      }

      // Cold cache: nothing to paint, so the sync is worth waiting for.
      await waitForSync(ticket, 30000);
      if (this._destroyed) return false;
      const cold = await this._readDaemonCache(mailbox);
      if (!cold) return false;

      this._lastLoadedEmails = contentQueueRows(cold.emails);
      console.log(
        `[Pipeline:${this.account.email}] ${mailbox}: ${cold.emails.length}/${cold.totalEmails ?? '?'} headers from daemon cache`
      );
      return true;
    } catch (e) {
      console.warn(`[Pipeline:${this.account.email}] Daemon header sync failed for ${mailbox}:`, e.message);
      return false;
    }
  }

  /** The daemon's header sidecars for one mailbox, or null when it cached nothing. */
  async _readDaemonCache(mailbox) {
    const meta = await db.getEmailHeadersMeta(this.accountId, mailbox);
    if (!meta?.totalCached) return null;
    const cached = await db.getEmailHeadersPartial(this.accountId, mailbox, meta.totalCached);
    if (!cached?.emails?.length) return null;
    return cached;
  }

  /**
   * Re-read the cache once this sync completes, and tell the caller what changed.
   * Never throws and never rejects: a timed-out or failed sync just leaves the
   * headers already painted standing.
   */
  async _reloadWhenSynced(ticket, mailbox) {
    try {
      const result = await waitForSync(ticket, 30000);
      if (this._destroyed) return;

      const fresh = await this._readDaemonCache(mailbox);
      if (!fresh || this._destroyed) return;

      this._lastLoadedEmails = contentQueueRows(fresh.emails);
      this.onHeadersRefreshed(mailbox, fresh.emails, result);
    } catch (e) {
      console.warn(`[Pipeline:${this.account.email}] ${mailbox}: sync reload skipped:`, e.message);
    }
  }

  /** Graph API header loading — uses graphListFolders + graphListMessages with skip pagination */
  async _loadHeadersGraph(mailbox, { firstPageOnly = false } = {}) {
    console.log(`[Pipeline:${this.account.email}] Loading Graph headers for ${mailbox}...`);

    // 1. Fetch folder list to find the Graph folder ID (the daemon sends the
    // account's token, refreshed when due)
    const graphFolders = await api.graphListFolders(this.account);
    await adoptGraphFolderKeysFromListing(this.account, graphFolders);
    const targetFolder = graphFolders.find(f => storageKeyOf(f) === mailbox);

    if (!targetFolder) {
      console.warn(`[Pipeline:${this.account.email}] No Graph folder matching "${mailbox}"`);
      return;
    }

    // 2. Paginate through all messages
    const allHeaders = [];
    const PAGE_SIZE = 200;
    let skip = 0;
    let hasMore = true;

    while (hasMore && !this._destroyed && !this._paused) {
      const result = await listGraphMessages(
        this.accountId, mailbox, this.account, targetFolder.id,
        { top: PAGE_SIZE, skip }
      );

      const headers = result.headers || [];
      allHeaders.push(...headers);

      hasMore = !firstPageOnly && !!result.nextLink && headers.length === PAGE_SIZE;
      skip += headers.length;

      if (hasMore) await new Promise(r => setTimeout(r, 0));
    }

    if (firstPageOnly && allHeaders.length > 0 && !this._destroyed) {
      // One page is not the folder: no total is claimed.
      await db.saveEmailHeaders(this.accountId, mailbox, allHeaders, null);
      return;
    }
    if (allHeaders.length > 0 && !this._destroyed) {
      await db.saveEmailHeaders(this.accountId, mailbox, allHeaders, allHeaders.length);
      this._lastLoadedEmails = contentQueueRows(allHeaders);

      // UID → Graph message ID for the content caching phase. Read off the
      // rows, which listGraphMessages stamped from the same response that
      // allocated their uids — no second array to keep in step.
      const idMap = new Map();
      for (const h of allHeaders) {
        if (h._graphId) idMap.set(h.uid, h._graphId);
      }
      this._graphIdMap = idMap;

      console.log(`[Pipeline:${this.account.email}] Cached ${allHeaders.length} Graph headers for ${mailbox}`);
    }
  }

  /**
   * Phase 2: Cache email bodies with concurrent workers.
   * @param {number[]} uids - UIDs to download
   * @param {string} mailbox - Mailbox name (default 'INBOX')
   */
  async startContentCaching(uids, mailbox = 'INBOX') {
    this._attachmentsPrefetched = false;
    if (this._destroyed || uids.length === 0) {
      if (!this._destroyed) this._prefetchAttachments(mailbox);
      this.onComplete();
      return;
    }

    // Asleep until the daily download limit resets: what is new joins the
    // queue behind what is already waiting, and nothing is launched. The
    // cascade to the other accounts is not held up by this one. Uids of
    // another mailbox can not join: they would be fetched from the sleeping
    // queue's mailbox. The newest mailbox asked for replaces the queue (the
    // other one is worked out again when it is next shown).
    if (this._limitTimer) {
      if (mailbox !== this._limitMailbox) {
        this._queue = [...uids];
        this._retryQueue = [];
        this._completed = 0;
        this._limitMailbox = mailbox;
      } else {
        const waiting = new Set(this._queue);
        for (const uid of uids) if (!waiting.has(uid)) this._queue.push(uid);
      }
      this._total = this._completed + this._queue.length;
      this.onProgress(this.state);
      this.onComplete();
      return;
    }

    this._phase = 'content';
    this._limitMailbox = null; // a new pass: no queue from an earlier sleep is left
    this._queue = [...uids];
    this._retryQueue = [];
    this._retryDelay = 3000;
    this._completed = 0;
    this._total = uids.length;
    this._activeSlots = 0;
    if (this._retryTimer) clearTimeout(this._retryTimer);

    console.log(`[Pipeline:${this.account.email}] Starting content caching: ${uids.length} emails, concurrency=${this.concurrency}`);
    this.onProgress(this.state);

    // Launch concurrent worker slots with 100ms stagger
    for (let i = 0; i < this.concurrency; i++) {
      setTimeout(() => this._workerLoop(i, mailbox), i * 100);
    }
  }

  async _workerLoop(slotIndex, mailbox) {
    this._activeSlots++;

    const isGraph = isGraphAccount(this.account);

    while (!this._destroyed && !this._paused && !this._limitTimer) {
      const uid = this._queue.shift();
      if (uid === undefined) break; // queue empty, slot goes idle

      try {
        let email;

        if (isGraph) {
          // Graph API: fetch MIME, cache to Maildir, return parsed email
          const graphId = this._graphIdMap?.get(uid);
          if (!graphId) {
            console.warn(`[Pipeline:${this.account.email}] No Graph ID for UID ${uid}, skipping`);
            this._completed++;
            this.onProgress(this.state);
            continue;
          }
          // 'backfill': the download mode's window decides what stays on disk.
          email = await api.graphCacheMime(this.account, graphId, mailbox, uid, 'backfill');
        } else {
          // IMAP: light fetch auto-persists .eml to Maildir in Rust, returns metadata only.
          // Background lane: the pipeline runs for the whole mailbox and must never
          // sit on the permits a click on a single message needs.
          // 'backfill': the download mode's window decides what stays on disk
          // (an opened message is cached in every mode but On Demand).
          email = await api.fetchEmailLight(this.account, uid, mailbox, this.accountId, { background: true, intent: 'backfill' });
        }

        // No webview body cache fill: the fetch stored the .eml, and opening
        // the message reads it back. Parking every background body here too
        // kept up to 128 MB of mail nobody opened, pinned against the
        // prefetch eviction pass.

        // Update hasAttachments on the email list item — mutate in place to avoid
        // creating a new emails array (which would trigger expensive re-renders)
        if (email?.hasAttachments) {
          const state = useMailStore.getState();
          // This pass is for one (account, mailbox); the screen may show another, whose
          // row under the same number is a different message.
          const target = state.emails.find(e => sameMessage(e, { accountId: this.accountId, mailbox, uid }, state));
          if (target) target.hasAttachments = true;
          // emails[] is the canonical list — already updated by UID above
        }

        this._completed++;
        this._retryDelay = 3000; // reset on success
        this.onProgress(this.state);
      } catch (error) {
        // The daemon refused the fetch: today's daily download limit is spent.
        // The message is fine and every other one would be refused too, so
        // nothing is retried and nothing is lost: the uid goes back to the
        // front and the whole pass sleeps until the limit resets.
        if (error?.limitReached) {
          this._queue.unshift(uid);
          this._pauseForLimit(error.resumeAfterMs, mailbox);
          break;
        }

        // The server proved this uid is gone (MessageGoneError). Retrying only
        // re-asks the same question the fetch just answered: UID 46856 was
        // refetched 47 times this way, background lane, ~40s of Gmail each,
        // because this loop never checked the flag selectEmail's own prune
        // already keys off. Same helper, shared with the click and prefetch
        // paths.
        if (await _pruneIfGone(error, uid, { accountId: this.accountId, mailbox })) {
          this._completed++;
          this.onProgress(this.state);
          continue;
        }

        // A refused token is the daemon's to renew before the retry.
        console.error(`[Pipeline:${this.account.email}] Failed UID ${uid}:`, error.message || error);
        this._retryQueue.push(uid);
      }

      // Small breathing room between fetches (yield to event loop)
      await new Promise(r => setTimeout(r, 10));
    }

    this._activeSlots--;

    // Asleep for the daily limit: neither "done" nor a retry. The last slot out
    // hands the cascade on (other accounts have limits of their own) and goes
    // idle; the queue, and the timer that restarts it, stay.
    if (this._limitTimer) {
      if (this._activeSlots === 0 && !this._destroyed) {
        this._phase = 'idle';
        this.onProgress(this.state);
        this.onComplete();
      }
      return;
    }

    // Last slot to finish checks if we need retries or are done
    if (this._activeSlots === 0 && !this._destroyed) {
      if (this._queue.length === 0 && this._retryQueue.length > 0) {
        // Every body the server would give is on disk; the stragglers may
        // never come (a refused uid retries for ever). Sweep now.
        this._prefetchAttachments(mailbox);
        this._scheduleRetry(mailbox);
      } else if (this._queue.length === 0 && this._retryQueue.length === 0) {
        this._finish(mailbox);
      }
    }
  }

  /**
   * Sleep until the account's daily download limit resets. One timer for the
   * whole pipeline however many slots hit the limit; `resumeAfterMs` is the
   * daemon's next UTC midnight (epoch ms), a few seconds of margin on top so
   * the day has certainly turned over when the first fetch goes out again.
   */
  _pauseForLimit(resumeAfterMs, mailbox) {
    if (this._limitTimer || this._destroyed) return;
    const fallback = Math.floor(Date.now() / 86_400_000 + 1) * 86_400_000;
    const at = Number.isFinite(resumeAfterMs) ? resumeAfterMs : fallback;
    const wait = Math.max(0, at - Date.now()) + LIMIT_RESUME_MARGIN_MS;
    console.log(`[Pipeline:${this.account.email}] Daily download limit reached — download-ahead sleeps ${Math.round(wait / 60000)} min`);
    if (this._retryTimer) {
      clearTimeout(this._retryTimer);
      this._retryTimer = null;
    }
    this._limitMailbox = mailbox;
    // Read when it fires: another mailbox's queue may have replaced this one meanwhile.
    this._limitTimer = setTimeout(() => {
      this._limitTimer = null;
      this._resumeAfterLimit(this._limitMailbox);
    }, wait);
  }

  /**
   * The account's download cap was switched off or its limit changed in
   * Settings: stop sleeping now instead of at the next UTC day. If the day is
   * still spent under the new limit, the first fetch is refused and the pass
   * sleeps again. A pipeline that is paused meanwhile waits for `resume()`.
   */
  wakeFromLimit() {
    if (!this._limitTimer || this._destroyed) return;
    clearTimeout(this._limitTimer);
    this._limitTimer = null;
    this._resumeAfterLimit(this._limitMailbox);
  }

  _resumeAfterLimit(mailbox) {
    if (this._destroyed) return;
    this._queue = [...this._retryQueue, ...this._queue];
    this._retryQueue = [];
    if (this._queue.length === 0) return;
    this._phase = 'content';
    this.onProgress(this.state);
    // Paused meanwhile (offline, another account active): `resume()` launches.
    if (this._paused) return;
    const slots = Math.min(this.concurrency - this._activeSlots, this._queue.length);
    for (let i = 0; i < slots; i++) {
      setTimeout(() => this._workerLoop(i, mailbox), i * 100);
    }
  }

  _scheduleRetry(mailbox) {
    if (this._destroyed || this._retryQueue.length === 0 || this._retryTimer) return;

    const delay = this._retryDelay;
    console.log(`[Pipeline:${this.account.email}] Retrying ${this._retryQueue.length} failed UIDs in ${delay / 1000}s`);

    this._retryTimer = setTimeout(() => {
      this._retryTimer = null;
      if (this._destroyed || this._activeSlots > 0) return;
      this._queue = [...this._retryQueue, ...this._queue];
      this._retryQueue = [];
      this._retryDelay = Math.min(delay * 2, 120000);

      for (let i = 0; i < this.concurrency; i++) {
        setTimeout(() => this._workerLoop(i, mailbox), i * 100);
      }
    }, delay);
  }

  /**
   * Bodies first, attachments after: once the mailbox's body pass has drained,
   * Rust sweeps its .eml files newest-first on its own thread and writes each
   * real attachment to the cache. Once per run, only when the setting asks.
   */
  _prefetchAttachments(mailbox) {
    if (this._attachmentsPrefetched || !useSettingsStore.getState().autoDownloadAttachments) return;
    this._attachmentsPrefetched = true;
    api.prefetchAttachments(this.accountId, mailbox)
      .catch(e => console.warn(`[Pipeline:${this.account.email}] Attachment prefetch failed:`, e.message || e));
  }

  async _finish(mailbox = 'INBOX') {
    console.log(`[Pipeline:${this.account.email}] Content caching complete (${this._completed}/${this._total})`);
    this._phase = 'done';
    this._prefetchAttachments(mailbox);
    this._lastLoadedEmails = null; // Free header data — no longer needed
    this._graphIdMap = null;

    // Refresh saved/archived IDs for this account if it's the active one.
    // Only in a view of that one folder: a branch listing's activeMailbox is
    // its root, a real folder, but its rows come from every folder under it.
    // Treating it as the root saved all of them, and the branch's total, into
    // the root's header cache, and repainted the root's vault rows into a list
    // loadSubtree cleared of them on purpose.
    const { activeAccountId, activeMailbox } = useMailStore.getState();
    if (this.accountId === activeAccountId && mailbox === activeMailbox && !spansMailboxes(useMailStore.getState())) {
      try {
        const vault = await db.getVaultUidSets(activeAccountId, activeMailbox);
        // The read yielded: a view switched to since owns the store now.
        const live = useMailStore.getState();
        if (live.activeAccountId === activeAccountId && live.activeMailbox === activeMailbox && !spansMailboxes(live)) {
          // I-5: an unknown read (`null`) keeps the store's current saved and
          // archived values instead of adopting "nothing is in the vault".
          // The store's sets are keyed by folder; the daemon reads take this
          // folder's bare uids.
          const newArchivedUids = vault?.archived ?? vaultUids(live.archivedEmailIds, activeAccountId, activeMailbox);
          setArchivedGroup(activeAccountId, activeMailbox, vault?.archived ?? null);
          useMailStore.setState({
            savedEmailIds: vaultKeys(activeAccountId, activeMailbox, vault?.saved) ?? live.savedEmailIds,
            archivedEmailIds: vaultKeys(activeAccountId, activeMailbox, vault?.archived) ?? live.archivedEmailIds,
          });
          // Refresh archived emails from disk (async Rust, won't freeze UI)
          if (newArchivedUids.size > 0) {
            const here = () => {
              const current = useMailStore.getState();
              return current.activeAccountId === activeAccountId && current.activeMailbox === activeMailbox && !spansMailboxes(current);
            };
            readArchivedRows(useMailStore, activeAccountId, activeMailbox, newArchivedUids, { here }).catch(() => {});
          }
          useMailStore.getState().updateSortedEmails();

          // Persist updated hasAttachments values to headers cache
          const { emails, totalEmails } = useMailStore.getState();
          db.saveEmailHeaders(activeAccountId, activeMailbox, emails, totalEmails)
            .catch(e => console.warn(`[Pipeline:${this.account.email}] Failed to save updated headers:`, e));
        }
      } catch (e) {
        console.warn(`[Pipeline:${this.account.email}] Failed to refresh saved IDs:`, e);
      }
    }

    this.onProgress(this.state);
    this.onComplete();
  }

  /**
   * Returns a promise that resolves when the current content caching run completes.
   * Also resolves if the pipeline is destroyed before completion.
   * Idempotent: returns the same promise if called multiple times.
   */
  waitForComplete() {
    // Already finished, idle, or destroyed — resolve immediately
    if (this._phase === 'idle' || this._phase === 'done' || this._destroyed) return Promise.resolve();
    // Reuse existing wait promise if one exists
    if (this._waitPromise) return this._waitPromise;

    this._waitPromise = new Promise(resolve => {
      this._waitResolve = resolve;
      const origComplete = this.onComplete;
      this.onComplete = () => {
        this._waitResolve = null;
        this._waitPromise = null;
        origComplete();
        resolve();
      };
    });
    return this._waitPromise;
  }

  pause() {
    this._paused = true;
  }

  resume(mailbox = 'INBOX') {
    if (!this._paused) return;
    this._paused = false;

    // The daily limit's own timer restarts a pass that slept for it; coming
    // back online or switching accounts must not wake it early.
    if (this._limitTimer) return;

    // Re-launch idle slots if we have work to do. A queue that slept at the
    // limit runs in its own mailbox, whatever the caller says ('INBOX' from
    // an account switch or coming back online). Read when the slot starts: a
    // new pass started right after this resume replaces the queue and clears it.
    if (this._phase === 'content' && this._queue.length > 0) {
      const slotsToLaunch = Math.min(this.concurrency - this._activeSlots, this._queue.length);
      for (let i = 0; i < slotsToLaunch; i++) {
        setTimeout(() => this._workerLoop(i, this._limitMailbox ?? mailbox), i * 100);
      }
    }
  }

  destroy() {
    this._destroyed = true;
    this._queue = [];
    this._retryQueue = [];
    // Do NOT reset _activeSlots — let in-flight workers drain naturally.
    // Workers check _destroyed and exit cleanly on their own.
    if (this._retryTimer) {
      clearTimeout(this._retryTimer);
      this._retryTimer = null;
    }
    if (this._limitTimer) {
      clearTimeout(this._limitTimer);
      this._limitTimer = null;
    }
    this._phase = 'idle';
    this._graphIdMap = null;
    // Resolve any pending waitForComplete() promise so callers don't hang forever
    if (this._waitResolve) {
      this._waitResolve();
      this._waitResolve = null;
      this._waitPromise = null;
    }
  }
}
