import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { Popover, MenuItem } from '../ui/Popover';
import { Button } from '../ui/Button';
import { ConfirmDialog } from '../ConfirmDialog';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useAccountStore, getAccounts } from '../../stores/accountStore';
import { useSettingsStore, hasPremiumAccess } from '../../stores/settingsStore';
import { useLearningStore } from '../../stores/learningStore';
import * as classificationService from '../../services/classificationService';
import { bulkOperationManager } from '../../services/BulkOperationManager';
import { PHASE_LABELS } from '../BulkOperationProgress';
import { PremiumFeaturesLink } from '../PremiumFeaturesLink';
import { EmailPreviewFrame } from '../email/EmailPreviewFrame';
import { usePremiumPriceBlurb } from '../../hooks/usePremiumPricing.js';
// Lazy-loaded in openPreview to avoid circular import at startup
let _getRealAttachments = null;
let _replaceCidUrls = null;
let _AttachmentItem = null;

async function loadAttachmentDeps() {
  if (!_getRealAttachments) {
    const utils = await import('../../services/attachmentUtils');
    _getRealAttachments = utils.getRealAttachments;
    _replaceCidUrls = utils.replaceCidUrls;
  }
  if (!_AttachmentItem) {
    const bar = await import('../email/AttachmentBar');
    _AttachmentItem = bar.AttachmentItem;
  }
}
import {
  Lock, Loader, Trash2, Archive, Clock, Sparkles, ChevronLeft, Paperclip,
} from 'lucide-react';
import { formatEmailDate } from '../../utils/dateFormat';
import { senderLine } from '../../utils/emailParser';
import { t as tr, t, tErr, useT } from '../../i18n/index.js';
import { captureSelectionSnapshot } from '../../services/headerIdentity';
import { normalizeMessageId } from '../../utils/replyPolicy';
import { formatArchiveBackupDeleteOutcome } from '../email/MailboxSummary';
import { Private } from '../privacy/Private';
import { mailboxLabel } from '../../utils/imapUtf7';
import { formatCount } from '../../utils/formatCount';

const DEFAULT_CATEGORIES = [
  'newsletter', 'promotional', 'notification', 'transactional',
  'personal', 'work', 'spam-likely',
];

const CATEGORY_LABELS = () => ({
  newsletter: tr('settings.cleanup.newsletter'),
  promotional: tr('settings.cleanup.promotional'),
  notification: tr('settings.cleanup.notification'),
  transactional: tr('settings.cleanup.transactional'),
  personal: tr('settings.cleanup.personal'),
  work: tr('settings.cleanup.work'),
  'spam-likely': tr('settings.cleanup.spam'),
});

const ACTION_LABELS = () => ({ keep: tr('settings.migration.keep'), archive: tr('settings.cleanup.archiveAction'), 'delete-from-server': tr('common.delete'), review: tr('settings.ai.review') });
const ACTIONS = ['keep', 'archive', 'delete-from-server', 'review'];

// ── Dropdowns ─────────────────────────────────────────────────────────────

function CategoryDropdown({ current, categories, onChange }) {
  const [open, setOpen] = useState(false);
  const btnRef = useRef(null);
  const [pos, setPos] = useState({ top: 0, left: 0 });

  const handleOpen = (e) => {
    e.stopPropagation();
    if (!open && btnRef.current) {
      const r = btnRef.current.getBoundingClientRect();
      const menuW = 140;
      let left = r.left;
      if (left + menuW > window.innerWidth - 8) left = window.innerWidth - menuW - 8;
      if (left < 8) left = 8;
      let top = r.bottom + 4;
      if (top + 200 > window.innerHeight) top = r.top - 4; // flip above if near bottom
      setPos({ top, left });
    }
    setOpen(!open);
  };

  return (
    <div className="relative">
      <button
        ref={btnRef}
        onClick={handleOpen}
        className="text-[11px] px-2 py-0.5 rounded-full bg-mail-surface-hover text-mail-text-muted hover:bg-mail-accent/10 hover:text-mail-accent-text transition-colors"
      >
        {CATEGORY_LABELS()[current] || current}
      </button>
      <Popover open={open} onClose={() => setOpen(false)} role="menu" className="min-w-[140px]" style={{ top: pos.top, left: pos.left }}>
        {categories.map(cat => (
          <MenuItem
            key={cat}
            onClick={(e) => { e.stopPropagation(); onChange(cat); setOpen(false); }}
            className={`py-1.5 text-xs ${cat === current ? 'text-mail-accent-text font-medium' : ''}`}
          >
            {CATEGORY_LABELS()[cat] || cat}
          </MenuItem>
        ))}
      </Popover>
    </div>
  );
}

function ActionDropdown({ current, onChange }) {
  const [open, setOpen] = useState(false);
  const btnRef = useRef(null);
  const [pos, setPos] = useState({ top: 0, left: 0 });

  const handleOpen = (e) => {
    e.stopPropagation();
    if (!open && btnRef.current) {
      const r = btnRef.current.getBoundingClientRect();
      const menuW = 120;
      let left = r.left;
      if (left + menuW > window.innerWidth - 8) left = window.innerWidth - menuW - 8;
      if (left < 8) left = 8;
      let top = r.bottom + 4;
      if (top + 150 > window.innerHeight) top = r.top - 4;
      setPos({ top, left });
    }
    setOpen(!open);
  };

  return (
    <div className="relative">
      <button
        ref={btnRef}
        onClick={handleOpen}
        className="text-[11px] px-2 py-0.5 rounded-full bg-mail-surface-hover text-mail-text-muted hover:bg-mail-accent/10 hover:text-mail-accent-text transition-colors"
      >
        {ACTION_LABELS()[current] || current}
      </button>
      <Popover open={open} onClose={() => setOpen(false)} role="menu" className="min-w-[120px]" style={{ top: pos.top, left: pos.left }}>
        {ACTIONS.map(act => (
          <MenuItem
            key={act}
            onClick={(e) => { e.stopPropagation(); onChange(act); setOpen(false); }}
            className={`py-1.5 text-xs ${act === current ? 'text-mail-accent-text font-medium' : ''}`}
          >
            {ACTION_LABELS()[act]}
          </MenuItem>
        ))}
      </Popover>
    </div>
  );
}

// ── Helpers ────────────────────────────────────────────────────────────────

function senderName(from) {
  if (!from) return t('settings.cleanup.unknown');
  // "Name <email>" → Name
  const match = from.match(/^(.+?)\s*<.*>$/);
  if (match) return match[1].trim();
  // Just email
  return from.split('@')[0];
}

// ── Memoized Row ─────────────────────────────────────────────────────────

const ROW_HEIGHT = 60;

const CleanupRow = React.memo(function CleanupRow({
  item, isSelected, allCategories, onToggleSelect, onPreview, onCorrectCategory, onCorrectAction,
}) {
  const t = useT();
  const c = item.classification || item;
  const mid = item.messageId;
  return (
    <div
      className={`flex items-center gap-3 p-3 rounded-lg border cursor-pointer ${
        isSelected ? 'border-mail-accent bg-mail-accent/5' : 'border-mail-border hover:bg-mail-surface-hover'
      }`}
      onClick={() => onPreview(item)}
      role="button" tabIndex={0}
      onKeyDown={event => {
        if (event.target !== event.currentTarget || !['Enter', ' '].includes(event.key)) return;
        event.preventDefault(); onPreview(item);
      }}
    >
      <input
        aria-label={t('workspace.selectMessage')}
        type="checkbox"
        checked={isSelected}
        onClick={(e) => e.stopPropagation()}
        onChange={() => onToggleSelect(mid)}
        className="custom-checkbox"
      />
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2">
          <p className="text-sm font-medium text-mail-text truncate"><Private kind="name">{senderName(item.from)}</Private></p>
          {item.date && (
            <span className="text-[11px] text-mail-text-muted shrink-0">{formatEmailDate(item.date)}</span>
          )}
        </div>
        <p className="text-xs text-mail-text-muted truncate"><Private kind="text">{item.subject || t('common.noSubject')}</Private></p>
      </div>
      <CategoryDropdown current={c.category} categories={allCategories} onChange={(cat) => onCorrectCategory(item, cat)} />
      <ActionDropdown current={c.action} onChange={(act) => onCorrectAction(item, act)} />
      <span className="text-[11px] text-mail-text-muted w-8 text-right shrink-0">
        {Math.round((c.confidence || 0) * 100)}%
      </span>
    </div>
  );
});

/**
 * The daemon runs a bulk operation only on messages it can name. A Cleanup row holds a Message-ID and
 * the uid it had when it was classified, so take the cached header under that uid, and only where it
 * is still the same message.
 */
async function proveMessages(accountId, mailbox, rows) {
  const { getEmailHeadersByUids } = await import('../../services/db');
  const headers = new Map((await getEmailHeadersByUids(accountId, mailbox, rows.map(r => r.uid))).map(h => [h.uid, h]));
  return rows.map(r => captureSelectionSnapshot(headers.get(r.uid), accountId, mailbox))
    .filter((hint, i) => hint?.messageId && normalizeMessageId(hint.messageId) === normalizeMessageId(rows[i].messageId));
}

// ── Exported Modal ────────────────────────────────────────────────────────

export function CleanupView({ accountId, onDetailChange, onUpgrade, active = true }) {
  const t = useT();
  const priceBlurb = usePremiumPriceBlurb();
  const selectedAccountId = useAccountStore(s => s.activeAccountId);
  const activeAccountId = accountId || selectedAccountId;
  // All Inboxes ('UNIFIED') is no folder of the account: its Inbox then.
  const activeMailbox = useAccountStore(s => (s.activeMailbox === 'UNIFIED' ? 'INBOX' : s.activeMailbox));
  const billingProfile = useSettingsStore(s => s.billingProfile);
  const customCategories = useSettingsStore(s => s.customCategories);
  const isPremium = hasPremiumAccess(billingProfile);
  const { recordCorrection } = useLearningStore();

  const threadSortOrder = useSettingsStore(s => s.threadSortOrder);

  const [summary, setSummary] = useState(null);
  const [results, setResults] = useState([]);
  const [summaryLoading, setSummaryLoading] = useState(false);
  const [resultsLoading, setResultsLoading] = useState(false);
  const [classStatus, setClassStatus] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [activeCategory, setActiveCategory] = useState('all');
  const [selectedIds, setSelectedIds] = useState(new Set());
  const [previewItem, setPreviewItem] = useState(null);
  const [previewEmail, setPreviewEmail] = useState(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState(null);
  const [bulkAction, setBulkAction] = useState(null); // 'delete' | 'archive' — confirmation pending
  const [bulkRunning, setBulkRunning] = useState(false);
  const [bulkProgress, setBulkProgress] = useState(null);
  const [bulkError, setBulkError] = useState(null);
  const listParentRef = useRef(null);

  const allCategories = [...DEFAULT_CATEGORIES, ...customCategories];

  const load = useCallback(async () => {
    if (!activeAccountId) return;
    // Phase 1: summary + status (fast, renders cards immediately)
    setSummaryLoading(true);
    setResultsLoading(true);
    setLoadError(null);
    try {
      const [s, cs] = await Promise.all([
        classificationService.getSummary(activeAccountId),
        classificationService.getStatus().catch(() => null),
      ]);
      setSummary(s);
      setClassStatus(cs);
    } catch (e) { setLoadError(tErr(e)); }
    setSummaryLoading(false);
    // Phase 2: full results list (may be large)
    try {
      const r = await classificationService.getResults(activeAccountId);
      const list = Array.isArray(r)
        ? r
        : Object.entries(r).map(([messageId, c]) => ({ messageId, classification: c }));
      setResults(list);
      // What is gone is no longer picked; what a run left behind still is.
      const there = new Set(list.map(r => r.messageId));
      setSelectedIds(prev => ([...prev].every(id => there.has(id)) ? prev : new Set([...prev].filter(id => there.has(id)))));
    } catch (e) { setLoadError(tErr(e)); }
    setResultsLoading(false);
  }, [activeAccountId]);

  const autoTriggered = useRef(false);

  useEffect(() => {
    closePreview();
    setSelectedIds(new Set());
    setActiveCategory('all');
    autoTriggered.current = false;
    load();
  }, [activeAccountId]);

  // Auto-trigger classification when view mounts with no results
  useEffect(() => {
    if (!activeAccountId || summaryLoading || resultsLoading) return;
    if (autoTriggered.current) return;
    if (summary && summary.total === 0 && !classStatus?.status?.includes?.('Running')) {
      autoTriggered.current = true;
      classificationService.run(activeAccountId).catch(() => {});
    }
  }, [activeAccountId, summary, summaryLoading, resultsLoading, classStatus]);

  // Re-run classification when custom categories change
  const prevCategoriesRef = useRef(customCategories);
  useEffect(() => {
    if (!activeAccountId) return;
    if (prevCategoriesRef.current !== customCategories) {
      prevCategoriesRef.current = customCategories;
      setClassStatus({ status: 'Running', classified: 0, total: 0, skipped_by_rules: 0 });
      classificationService.run(activeAccountId).catch(() => {});
    }
  }, [activeAccountId, customCategories]);

  useEffect(() => {
    if (!activeAccountId) return;
    const interval = setInterval(async () => {
      try {
        const cs = await classificationService.getStatus();
        setClassStatus(cs);
        if (cs?.status === 'Complete' || cs?.status === 'Idle') load();
      } catch {}
    }, 3000);
    return () => clearInterval(interval);
  }, [activeAccountId, load]);

  // Retain the preview while Settings is minimized; Escape belongs to mail.
  useEffect(() => {
    if (!active || !previewItem) return;
    const handleKeyDown = (e) => {
      if (e.key === 'Escape' && previewItem) {
        e.preventDefault();
        closePreview();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [active, previewItem]);

  const handleClassifyNow = async () => {
    if (!activeAccountId) return;
    setLoadError(null);
    setClassStatus({ status: 'Running', classified: 0, total: 0, skipped_by_rules: 0 });
    try { await classificationService.run(activeAccountId); } catch (e) {
      setClassStatus(null);
      setLoadError(tErr(e));
    }
  };

  const openPreview = async (item) => {
    setPreviewItem(item);
    onDetailChange?.(true);
    setPreviewEmail(null);
    setPreviewError(null);
    if (!item.uid || !activeAccountId) return;
    setPreviewLoading(true);
    await loadAttachmentDeps();
    // The resolver the chat view and export use: vault first, then the
    // account's own transport (Graph or IMAP) with a refreshed OAuth token.
    // The bespoke IMAP-only path here sent a stale token and swallowed the
    // failure, so the preview rendered an empty body.
    const header = { uid: item.uid, _accountId: activeAccountId, _mailbox: item.mailbox || 'INBOX' };
    // Lazy for the same circular-import reason as loadAttachmentDeps.
    const { resolveMessageBody } = await import('../../services/export/bodyResolver');
    const res = await resolveMessageBody(header, { accounts: getAccounts() })
      .catch(e => ({ ok: false, reason: e?.message || String(e) }));
    if (res.ok) setPreviewEmail(res.email);
    else setPreviewError(res.reason);
    setPreviewLoading(false);
  };

  const closePreview = () => {
    setPreviewItem(null);
    setPreviewEmail(null);
    onDetailChange?.(false);
  };

  const handleCorrectCategory = async (item, newCategory) => {
    const c = item.classification || item;
    const mid = item.messageId;
    await classificationService.overrideClassification(activeAccountId, mid, { category: newCategory });
    await recordCorrection(activeAccountId, { messageId: mid, from: item.from || mid, subject: item.subject || '' }, {
      originalCategory: c.category,
      correctedCategory: newCategory,
      correctedAction: c.action,
    });
    load();
  };

  const handleCorrectAction = async (item, newAction) => {
    const mid = item.messageId;
    await classificationService.overrideClassification(activeAccountId, mid, { action: newAction });
    load();
  };

  const handleBulkAction = async (action) => {
    if (!activeAccountId || bulkRunning) return;
    const picked = mailboxResults.filter(r => selectedIds.has(r.messageId) && r.uid);
    if (picked.length === 0) return;
    if (!getAccounts().some(a => a.id === activeAccountId)) return;
    const mailbox = activeMailbox || 'INBOX';

    setBulkRunning(true);
    setBulkAction(null);
    setBulkError(null);
    setBulkProgress({ total: picked.length, completed: 0, phase: action === 'delete' ? 'delete' : 'archive' });
    const fail = (error) => {
      setBulkRunning(false);
      setBulkProgress(null);
      setBulkError(tErr(error || 'errors.bulkOperationFailed'));
    };

    try {
      const targetHints = await proveMessages(activeAccountId, mailbox, picked);
      if (targetHints.length === 0) { fail('errors.bulkIdentityUncertain'); return; }
      await bulkOperationManager.start({
        // Cleanup clears the server: Archive keeps a verified vault copy and
        // then deletes the server one, so the message leaves this list.
        type: action === 'archive' ? 'archive_and_delete' : action,
        scope: { accountId: activeAccountId, mailbox, spans: false, keys: targetHints.map(h => h.uid), targetHints },
        onProgress: (op) => {
          setBulkProgress({ total: op.total, completed: op.completed, phase: op.currentPhase });
          // Nothing or not everything was done: the selection stays for another try.
          if (op.status === 'error') fail(op.lastError);
          else if (op.status === 'complete' || op.status === 'cancelled') {
            if (targetHints.length < picked.length) setBulkError(tErr('errors.bulkIdentityUncertain'));
            setBulkRunning(false);
            setBulkProgress(null);
            const kept = op.status === 'complete' && (formatArchiveBackupDeleteOutcome(op.result)
              || (op.errors ? t('bulk.result.keptDeleteFailed', { count: op.errors }) : null));
            if (kept) setBulkError(kept);
            else setSelectedIds(new Set());
            load();
          }
        },
      });
    } catch (e) {
      console.error('[Cleanup] Bulk action failed:', e);
      fail(e);
    }
  };

  const sortedResults = useMemo(() => {
    const parseTs = (d) => { if (!d) return 0; const t = new Date(d).getTime(); return isNaN(t) ? 0 : t; };
    const sorted = [...results].sort((a, b) => {
      const ta = parseTs(a.date);
      const tb = parseTs(b.date);
      return threadSortOrder === 'oldest-first' ? ta - tb : tb - ta;
    });
    return sorted;
  }, [results, threadSortOrder]);

  const mailboxResults = useMemo(() => {
    if (!activeMailbox) return sortedResults;
    return sortedResults.filter(r => (r.mailbox || 'INBOX') === activeMailbox);
  }, [sortedResults, activeMailbox]);

  const filteredResults = useMemo(() => {
    return activeCategory === 'all'
      ? mailboxResults
      : mailboxResults.filter(r => (r.classification?.category || r.category) === activeCategory);
  }, [mailboxResults, activeCategory]);

  const virtualizer = useVirtualizer({
    count: filteredResults.length,
    getScrollElement: () => listParentRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 8,
  });

  const toggleSelect = useCallback((mid) => {
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(mid)) next.delete(mid); else next.add(mid);
      return next;
    });
  }, []);

  // Compute counts from mailbox-filtered results (not raw summary which spans all mailboxes)
  const { mailboxTotal, deletableCount, archivableCount, mailboxByCategory } = useMemo(() => {
    let del = 0, arch = 0;
    const byCat = {};
    for (const r of mailboxResults) {
      const action = r.classification?.action || r.action;
      if (action === 'delete-from-server') del++;
      if (action === 'archive') arch++;
      const cat = r.classification?.category || r.category;
      if (cat) byCat[cat] = (byCat[cat] || 0) + 1;
    }
    return { mailboxTotal: mailboxResults.length, deletableCount: del, archivableCount: arch, mailboxByCategory: byCat };
  }, [mailboxResults]);

  const isClassifying = classStatus?.status === 'Running';
  const hasResults = summary && summary.total > 0;

  // ── Content sections ──────────────────────────────────────────────────

  const sortNow = (
    <>
      {loadError && <p role="alert" className="text-sm text-mail-danger max-w-sm mt-3">{t('settings.cleanup.loadFailed', { err: loadError })}</p>}
      <Button variant="primary" size="sm" className="mt-4" onClick={handleClassifyNow}>{t('settings.cleanup.sortNow')}</Button>
    </>
  );

  let content;

  if (!isPremium) {
    content = (
      <div className="flex flex-col items-center justify-center h-full px-8 text-center">
        <Lock className="w-10 h-10 text-mail-text-muted mb-4" />
        <h3 className="font-semibold text-lg mb-2">{t('settings.cleanup.emailCleanupPremiumFeature')}</h3>
        <p className="text-sm text-mail-text-muted max-w-sm">{t('settings.cleanup.automaticallyClassifyEmailsIntoCategories')}</p>
        {priceBlurb && (
          <p className="text-xs text-mail-text-muted mt-3">{priceBlurb}</p>
        )}
        {onUpgrade && (
          <Button variant="primary" size="sm" pill className="mt-4 text-xs" onClick={onUpgrade}>
            {t('common.upgrade')}
          </Button>
        )}
        <PremiumFeaturesLink className="mt-4" />
      </div>
    );
  } else if (summaryLoading && !hasResults && !isClassifying) {
    content = (
      <div className="flex items-center justify-center h-full">
        <Loader className="w-6 h-6 animate-spin text-mail-text-muted" />
      </div>
    );
  } else if (isClassifying && !hasResults) {
    const pct = classStatus.total > 0 ? (classStatus.classified / classStatus.total * 100) : 0;
    content = (
      <div className="flex flex-col items-center justify-center h-full text-center">
        <Loader className="w-10 h-10 text-mail-accent-text mb-4 animate-spin" />
        <h3 className="font-semibold text-base mb-2">{t('settings.cleanup.classifyingEmails')}</h3>
        <p className="text-sm text-mail-text-muted mb-4">
          {classStatus.total > 0 ? t('settings.cleanup.processed', { classStatus: classStatus.classified, classStatus2: classStatus.total }) : t('settings.cleanup.preparing')}
        </p>
        <div className="w-full max-w-xs h-2 bg-mail-surface-hover rounded-full overflow-hidden">
          {classStatus.total > 0
            ? <div className="h-full bg-mail-accent rounded-full transition-all duration-300" style={{ width: `${pct}%` }} />
            : <div className="h-full bg-mail-accent/50 rounded-full animate-pulse" style={{ width: '100%' }} />}
        </div>
      </div>
    );
  } else if (!hasResults) {
    content = (
      <div className="flex flex-col items-center justify-center h-full text-center">
        <Sparkles className="w-10 h-10 text-mail-text-muted mb-4" />
        <h3 className="font-semibold text-base mb-2">{t('settings.cleanup.noClassificationsYet')}</h3>
        <p className="text-sm text-mail-text-muted max-w-sm">
          {t('settings.cleanup.emailsAutomaticallyClassifiedTheyArrive')}
        </p>
        {sortNow}
      </div>
    );
  } else if (previewItem) {
    // Email preview — use full email data if loaded
    const c = previewItem.classification || previewItem;
    const email = previewEmail || previewItem;
    const from = senderLine(email.from);
    const to = Array.isArray(email.to)
      ? email.to.map(a => typeof a === 'object' ? `${a.name || ''} <${a.address || ''}>`.trim() : a).join(', ')
      : '';
    const rawAttachments = Array.isArray(previewEmail?.attachments) ? previewEmail.attachments : [];
    const attachments = _getRealAttachments ? _getRealAttachments(rawAttachments, previewEmail?.html) : [];
    const htmlContent = previewEmail?.html
      ? (attachments.length > 0 && _replaceCidUrls ? _replaceCidUrls(previewEmail.html, rawAttachments) : previewEmail.html)
      : null;

    content = (
      <div className="flex flex-col h-full overflow-hidden">
        {/* Email header */}
        <div className="px-6 py-4 border-b border-mail-border shrink-0">
          <h3 className="text-lg font-semibold text-mail-text mb-2"><Private kind="text">{email.subject || previewItem.subject || t('common.noSubject')}</Private></h3>
          <div className="text-sm text-mail-text-muted space-y-0.5">
            <p><span className="font-medium w-12 inline-block">{t('common.from')}</span> <span className="text-mail-text"><Private kind="name">{from}</Private></span></p>
            {to && <p><span className="font-medium w-12 inline-block">{t('common.to')}</span> <span className="text-mail-text"><Private kind="name">{to}</Private></span></p>}
            <p><span className="font-medium w-12 inline-block">{t('settings.cleanup.date')}</span> <span className="text-mail-text">{email.date || previewItem.date || ''}</span></p>
          </div>
          <div className="flex items-center gap-2 mt-3">
            <CategoryDropdown current={c.category} categories={allCategories} onChange={(cat) => handleCorrectCategory(previewItem, cat)} />
            <ActionDropdown current={c.action} onChange={(act) => handleCorrectAction(previewItem, act)} />
            <span className="text-[11px] text-mail-text-muted">{t('settings.cleanup.percentConfidence', { pct: Math.round((c.confidence || 0) * 100) })}</span>
          </div>
        </div>

        {/* Email body */}
        <div className="flex-1 overflow-y-auto">
          {previewLoading ? (
            <div className="flex items-center justify-center py-16">
              <Loader className="w-5 h-5 animate-spin text-mail-text-muted" />
            </div>
          ) : htmlContent ? (
            <EmailPreviewFrame html={htmlContent} title={t('settings.cleanup.emailPreview')} message={previewEmail} />
          ) : previewEmail?.textBody || previewEmail?.text ? (
            <pre className="text-sm text-mail-text whitespace-pre-wrap font-sans px-6 py-4"><Private kind="text">{previewEmail.textBody || previewEmail.text}</Private></pre>
          ) : previewError ? (
            <p role="alert" className="text-sm text-mail-text-muted px-6 py-4">{previewError}</p>
          ) : null}
        </div>

        {/* Attachments */}
        {attachments.length > 0 && (
          <div className="px-6 py-3 border-t border-mail-border shrink-0">
            <p className="text-xs text-mail-text-muted mb-2 flex items-center gap-1">
              <Paperclip size={12} />
              {t('common.attachmentCount', { count: attachments.length })}
            </p>
            <div className="flex flex-wrap gap-2">
              {attachments.map((att, i) => {
                const AttItem = _AttachmentItem;
                return AttItem ? (
                  <AttItem
                    key={i}
                    attachment={att}
                    attachmentIndex={att._originalIndex ?? i}
                    emailUid={previewItem.uid}
                    accountId={activeAccountId}
                    mailbox={previewItem.mailbox || 'INBOX'}
                    compact
                  />
                ) : (
                  <span key={i} className="text-xs text-mail-text-muted"><Private kind="filename">{att.filename || 'attachment'}</Private></span>
                );
              })}
            </div>
          </div>
        )}
      </div>
    );
  } else if (mailboxTotal === 0 && !resultsLoading && !isClassifying) {
    // Sorted mail in other folders only: three zeros and "Select All (0)" said nothing.
    content = (
      <div data-testid="cleanup-empty" className="flex flex-col items-center justify-center h-full px-8 text-center">
        <Sparkles className="w-10 h-10 text-mail-text-muted mb-4" />
        <h3 className="font-semibold text-base mb-2">{t('settings.cleanup.nothingSorted', { folder: mailboxLabel(activeMailbox || 'INBOX') })}</h3>
        <p className="text-sm text-mail-text-muted max-w-sm">{t('settings.cleanup.nothingSortedHint')}</p>
        {sortNow}
      </div>
    );
  } else {
    // Main results view
    content = (
      <div className="p-6 flex flex-col h-full overflow-hidden gap-5">
        {/* Inline progress when classifying with existing results */}
        {isClassifying && (
          <div className="flex items-center gap-3 p-3 rounded-lg bg-mail-accent/5 border border-mail-accent/20">
            <Loader size={16} className="animate-spin text-mail-accent-text shrink-0" />
            <span className="text-sm text-mail-text">
              {t('settings.cleanup.classifying', { progress: classStatus.total > 0 ? `${classStatus.classified}/${classStatus.total}` : t('settings.cleanup.preparing') })}
            </span>
            <div className="flex-1 h-1.5 bg-mail-surface-hover rounded-full overflow-hidden">
              {classStatus.total > 0
                ? <div className="h-full bg-mail-accent rounded-full transition-all duration-300" style={{ width: `${classStatus.classified / classStatus.total * 100}%` }} />
                : <div className="h-full bg-mail-accent/50 rounded-full animate-pulse" style={{ width: '100%' }} />}
            </div>
          </div>
        )}

        {/* Summary Cards */}
        <div data-testid="cleanup-summary" className="grid grid-cols-3 gap-4">
          <div className="p-4 rounded-xl bg-mail-surface border border-mail-border text-center">
            <p className="text-2xl font-bold text-mail-text">{formatCount(mailboxTotal)}</p>
            <p className="text-xs text-mail-text-muted mt-1">{t('settings.cleanup.classified')}</p>
          </div>
          <button
            onClick={() => {
              const ids = new Set(mailboxResults.filter(r => (r.classification?.action || r.action) === 'delete-from-server').map(r => r.messageId));
              setSelectedIds(ids);
            }}
            className="p-4 rounded-xl bg-mail-danger-tint border border-mail-danger/20 text-center hover:bg-mail-danger/20 transition-colors"
          >
            <p className="text-2xl font-bold text-mail-danger">{formatCount(deletableCount)}</p>
            <p className="text-xs text-mail-text-muted mt-1">{t('settings.cleanup.canDelete')}</p>
          </button>
          <button
            onClick={() => {
              const ids = new Set(mailboxResults.filter(r => (r.classification?.action || r.action) === 'archive').map(r => r.messageId));
              setSelectedIds(ids);
            }}
            className="p-4 rounded-xl bg-mail-accent-tint border border-mail-accent/20 text-center hover:bg-mail-accent/20 transition-colors"
          >
            <p className="text-2xl font-bold text-mail-accent-text">{formatCount(archivableCount)}</p>
            <p className="text-xs text-mail-text-muted mt-1">{t('settings.cleanup.canArchive')}</p>
          </button>
        </div>

        {/* Category Tabs */}
        <div className="flex flex-wrap gap-2">
          <button
            onClick={() => setActiveCategory('all')}
            className={`px-3 py-1.5 text-xs rounded-full border transition-colors ${
              activeCategory === 'all' ? 'bg-mail-accent-fill text-white border-mail-accent' : 'border-mail-border text-mail-text-muted hover:border-mail-accent'
            }`}
          >
            {t('settings.cleanup.allCount', { mailboxTotal })}
          </button>
          {allCategories.map(cat => {
            const count = mailboxByCategory[cat] || 0;
            if (count === 0) return null;
            return (
              <button key={cat} onClick={() => setActiveCategory(cat)}
                className={`px-3 py-1.5 text-xs rounded-full border transition-colors ${
                  activeCategory === cat ? 'bg-mail-accent-fill text-white border-mail-accent' : 'border-mail-border text-mail-text-muted hover:border-mail-accent'
                }`}
              >
                {CATEGORY_LABELS()[cat] || cat} ({count})
              </button>
            );
          })}
        </div>

        {/* Bulk Progress */}
        {bulkProgress && (
          <div className="flex items-center gap-3 p-3 rounded-lg bg-mail-surface border border-mail-accent/30">
            <Loader size={14} className="animate-spin text-mail-accent-text shrink-0" />
            <span className="text-sm text-mail-text">{PHASE_LABELS()[bulkProgress.phase]}…</span>
            <div className="flex-1 h-1.5 bg-mail-border rounded-full overflow-hidden">
              <div
                className="h-full bg-mail-accent rounded-full transition-all"
                style={{ width: `${bulkProgress.total ? (bulkProgress.completed / bulkProgress.total) * 100 : 0}%` }}
              />
            </div>
            <span className="text-xs text-mail-text-muted shrink-0">{bulkProgress.completed}/{bulkProgress.total}</span>
          </div>
        )}

        {bulkError && <p role="alert" className="text-sm text-mail-danger">{bulkError}</p>}

        {/* Selection Bar */}
        <div className="flex items-center gap-3 p-3 rounded-lg bg-mail-surface border border-mail-border">
          {selectedIds.size > 0 ? (
            <>
              <span className="text-sm text-mail-text font-medium">{t('common.selectedCount', { count: selectedIds.size, n: selectedIds.size })}</span>
              <button
                onClick={() => setBulkAction('delete')}
                disabled={bulkRunning}
                className="flex items-center gap-1.5 px-3 py-1.5 text-xs rounded-lg bg-mail-danger-tint text-mail-danger hover:bg-mail-danger/20 transition-colors disabled:opacity-50"
              >
                <Trash2 size={13} /> {t('settings.cleanup.deleteCount', { count: selectedIds.size })}
              </button>
              <button
                onClick={() => setBulkAction('archive')}
                disabled={bulkRunning}
                className="flex items-center gap-1.5 px-3 py-1.5 text-xs rounded-lg bg-mail-accent-tint text-mail-accent-text hover:bg-mail-accent/20 transition-colors disabled:opacity-50"
              >
                <Archive size={13} /> {t('settings.cleanup.archiveCount', { count: selectedIds.size })}
              </button>
              <button onClick={() => setSelectedIds(new Set())} className="ml-auto text-xs text-mail-text-muted hover:text-mail-text">{t('settings.cleanup.deselectAll')}</button>
            </>
          ) : (
            <button
              onClick={() => setSelectedIds(new Set(filteredResults.map(r => r.messageId)))}
              className="text-xs text-mail-text-muted hover:text-mail-text transition-colors"
            >
              {t('settings.cleanup.selectAllCount', { count: filteredResults.length })}
            </button>
          )}
        </div>

        {/* Email List — Virtualized */}
        {resultsLoading && results.length === 0 ? (
          <div className="space-y-1">
            {Array.from({ length: 8 }).map((_, i) => (
              <div key={`skel-${i}`} className="flex items-center gap-3 p-3 rounded-lg border border-mail-border animate-pulse">
                <div className="w-4 h-4 rounded bg-mail-surface-hover shrink-0" />
                <div className="flex-1 min-w-0 space-y-2">
                  <div className="flex items-center gap-2">
                    <div className="h-3.5 w-28 rounded bg-mail-surface-hover" />
                    <div className="h-3 w-16 rounded bg-mail-surface-hover" />
                  </div>
                  <div className="h-3 w-48 rounded bg-mail-surface-hover" />
                </div>
                <div className="h-5 w-16 rounded-full bg-mail-surface-hover" />
                <div className="h-5 w-14 rounded-full bg-mail-surface-hover" />
                <div className="h-3 w-8 rounded bg-mail-surface-hover" />
              </div>
            ))}
          </div>
        ) : (
          <div ref={listParentRef} className="flex-1 overflow-y-auto min-h-0">
            <div style={{ height: `${virtualizer.getTotalSize()}px`, width: '100%', position: 'relative' }}>
              {virtualizer.getVirtualItems().map(virtualItem => {
                const item = filteredResults[virtualItem.index];
                return (
                  <div
                    key={virtualItem.key}
                    style={{
                      position: 'absolute',
                      top: 0,
                      left: 0,
                      width: '100%',
                      height: `${virtualItem.size}px`,
                      transform: `translateY(${virtualItem.start}px)`,
                    }}
                  >
                    <CleanupRow
                      item={item}
                      isSelected={selectedIds.has(item.messageId)}
                      allCategories={allCategories}
                      onToggleSelect={toggleSelect}
                      onPreview={openPreview}
                      onCorrectCategory={handleCorrectCategory}
                      onCorrectAction={handleCorrectAction}
                    />
                  </div>
                );
              })}
            </div>
          </div>
        )}

      </div>
    );
  }

  // ── Modal shell (same pattern as TimeCapsule) ─────────────────────────

  return (
    <div className="flex flex-col h-full overflow-hidden relative">
      {/* Sub-header for preview navigation */}
      {previewItem && (
        <div className="flex items-center gap-2 px-6 py-2 border-b border-mail-border shrink-0">
          <Button variant="ghost" icon size="sm" data-nav-back="" onClick={() => closePreview()}>
            <ChevronLeft size={18} className="text-mail-text-muted" />
          </Button>
          <span className="text-sm font-medium text-mail-text truncate"><Private kind="text">{previewItem.subject || t('settings.cleanup.emailFallback')}</Private></span>
        </div>
      )}

      {/* Content */}
      <div className="flex-1 overflow-hidden">
        {content}
      </div>

      <ConfirmDialog
        isOpen={bulkAction !== null}
        onClose={() => setBulkAction(null)}
        onConfirm={() => handleBulkAction(bulkAction)}
        destructive={bulkAction === 'delete'}
        title={bulkAction === 'delete' ? t('settings.cleanup.deleteEmails') : t('settings.cleanup.archiveEmails')}
        description={bulkAction === 'delete'
          ? t('settings.cleanup.willDeleteFromServer', { count: selectedIds.size })
          : t('settings.cleanup.willArchiveThenDelete', { count: selectedIds.size })}
        confirmLabel={bulkAction === 'delete' ? t('common.delete') : t('settings.cleanup.archiveAction')}
        cancelLabel={t('common.cancel')}
      />
    </div>
  );
}
