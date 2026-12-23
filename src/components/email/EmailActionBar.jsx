import { SheetMessage } from '../../ui/mail/Reader.jsx';
import { useFoldable } from '../../ui/workspace/useNarrow';
import React, { memo, useState } from 'react';
import { motion } from 'framer-motion';
import { useUnsubscribeStore, unsubscribeTarget } from '../../stores/unsubscribeStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useTagStore } from '../../stores/tagStore';
import { useMailStore } from '../../stores/mailStore';
import { selectionKey } from '../../stores/slices/unifiedHelpers';
import { openCompose } from '../../utils/composeOpener';
import { replyTarget } from '../../utils/replyTarget';
import { QuickActions } from '../QuickActions';
import { SnoozePicker } from '../SnoozePicker';
import { useQuickActionConfiguration } from '../../hooks/useQuickActionConfiguration';
import { useT } from '../../i18n/index.js';
import { readerFacts, savedMailboxes } from '../../utils/quickActionFacts';
import { describeQuickAction } from '../../utils/quickActionCatalog';
import { exportEml } from '../../services/workflows/exportEml';
import { deletesEverywhere, runMessageAction } from '../../utils/messageActions';
import { withNotSpam } from '../../utils/quickActions';
import { NotSpamButton } from '../NotSpamButton';

const EMPTY_ARRAY = Object.freeze([]);

// A message's actions, in every reader on every platform: the person's own list, in their order,
// as many as fit and all of them in the sheet. The color style only colors them.
export const EmailActionBar = memo(function EmailActionBar({
  email, variant = 'single', onReply, onReplyAll, onForward, onArchive, onDelete,
  onDeleteEverywhere, onMove, onToggleRead, onToggleFlag, onSpam, onApplyLocalLabel,
  onReplyTemplate, onOpenInWindow, onViewSource, onExport, onToggleEmailTheme, onKeep, isKept = false, keepsThread = false,
  emailThemeDark, isArchived, isRead, isLocalOnly, isSentEmail, singleRecipient,
  configOverride, onActionPreview, preview = false,
  disabled = {}, moveButtonRef, moveDropdownOpen = false, onMenuOpenChange, onActionStart,
}) {
  const t = useT();
  const display = useSettingsStore(s => s.actionButtonDisplay);
  const deleteAction = useSettingsStore(s => s.deleteAction);
  const localLabels = useTagStore(s => s.tags) || EMPTY_ARRAY;
  const templates = useSettingsStore(s => s.emailTemplates) || EMPTY_ARRAY;
  const applyTag = useTagStore(s => s.applyTag);
  const { config: storedConfig } = useQuickActionConfiguration('reader');
  const [snoozeRect, setSnoozeRect] = useState(null);
  const config = configOverride || storedConfig;
  const state = useMailStore.getState();
  // Which actions are on offer follows from the handlers this host wired: a
  // missing one hides its action.
  const facts = readerFacts(email, state, {
    onReply, onReplyAll, onForward, onArchive, onDelete, onDeleteEverywhere, onMove, onToggleRead, onToggleFlag,
    onSpam, onApplyLocalLabel, onOpenInWindow, onViewSource, onExport, onToggleEmailTheme, onKeep, isKept, keepsThread,
    isRead, isArchived, isLocalOnly, isSentEmail, singleRecipient, emailThemeDark, disabled,
  }, config.entries, { canTag: !!applyTag });
  const [location] = facts.locations;
  const { accountId } = facts;
  const read = !facts.has.markRead;
  const flagged = facts.has.unstar;
  const hasExplicitStarModes = facts.explicit.star;
  const ctx = { tags: localLabels, templates, folders: id => savedMailboxes(state, id) };

  // What each action does here, for runMessageAction: this one message, and
  // the handlers its host wired (a missing one does nothing).
  const call = (handler, ...args) => (handler ? () => handler(email, ...args) : undefined);
  const actionCtx = {
    hasUnread: !read, deletesEverywhere: deletesEverywhere(deleteAction, facts), flagged, starToggles: !hasExplicitStarModes,
    compose: mode => ({ reply: onReply, replyAll: onReplyAll, forward: onForward }[mode]?.(email)),
    replyTemplate: async (templateId) => {
      const template = templates.find(item => item.id === templateId);
      if (onReplyTemplate) onReplyTemplate(email, template);
      else openCompose({ mode: 'reply', replyTo: await replyTarget(email, null, useMailStore.getState()), templateBody: template.body });
    },
    archive: call(onArchive), unarchive: call(onArchive),
    delete: call(onDelete), deleteServer: call(onDelete), deleteEverywhere: call(onDeleteEverywhere),
    // The direction the button shows, not one each handler re-reads off an
    // email copy that may be older than `read`.
    setRead: onToggleRead && (value => onToggleRead(email, value)),
    setFlagged: onToggleFlag && (value => onToggleFlag(email, value)),
    moveTo: mailbox => useMailStore.getState().moveEmails([selectionKey(email, useMailStore.getState())], mailbox),
    pickFolder: call(onMove),
    spam: onSpam ? () => onSpam(email) : facts.junkPath ? () => useMailStore.getState().moveEmails([selectionKey(email, state)], facts.junkPath) : undefined,
    pickSnooze: (event) => setSnoozeRect(event.currentTarget.getBoundingClientRect()),
    tag: tagId => (onApplyLocalLabel ? onApplyLocalLabel(email, tagId) : applyTag(email, location, tagId)),
    export: call(onExport), exportEml: () => exportEml([email], useMailStore.getState()),
    unsubscribe: () => useUnsubscribeStore.getState().request(unsubscribeTarget(email, accountId)),
    openInWindow: call(onOpenInWindow), viewSource: call(onViewSource), toggleTheme: call(onToggleEmailTheme),
    keep: call(onKeep),
    notSpam: () => useMailStore.getState().moveEmails(facts.spamKeys, 'INBOX')
      .catch(error => useMailStore.setState({ error: t('list.moveFailed', { err: error?.message || error }) })),
  };

  // A foldable's own strip (DuoBar) carries Reply for the open message: the bar leaves it to the sheet.
  const foldable = useFoldable() && variant !== 'chat' && !preview;
  const shownConfig = withNotSpam(config, facts.inSpam);
  const descriptors = shownConfig.entries.map(entry => ({
    ...describeQuickAction('reader', entry, facts, ctx),
    ...(foldable && entry.action === 'reply' && { sheetOnly: true }),
    buttonRef: entry.action === 'move' ? moveButtonRef : undefined,
    expanded: entry.action === 'move' ? moveDropdownOpen : undefined,
    onActivate: async (event) => {
      try {
        await (onActionPreview ? onActionPreview(entry, email) : runMessageAction(entry, actionCtx, event));
      } catch (error) {
        useMailStore.setState({ error: error?.message || String(error) });
      }
    },
  })).filter(descriptor => !descriptor.hidden);

  const snoozePicker = snoozeRect && email && (
    <SnoozePicker keys={[selectionKey(email, useMailStore.getState())]} anchorRect={snoozeRect} onClose={() => setSnoozeRect(null)} />
  );
  const identity = `${email?._accountId}:${email?._mailbox}:${email?.uid}`;
  const actions = <>
    <NotSpamButton config={shownConfig} descriptors={descriptors} labelled onActionStart={onActionStart} />
    <QuickActions surface="reader" config={shownConfig} descriptors={descriptors} display={display} preview={preview}
      buttonClassName="email-action-button" identity={identity} onOpenChange={onMenuOpenChange} onActionStart={onActionStart}
      menuTitle={t('contacts.scope.email')} menuHeader={email && <SheetMessage email={email} />} />
    {snoozePicker}
  </>;
  if (variant === 'chat') return <motion.div initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 4 }}
    transition={{ duration: .15 }} className="email-action-bar email-action-chat">{actions}</motion.div>;
  return <div className="email-action-bar" data-fold-slot="tools">{actions}</div>;
});
