// App's per-window producer for resolved reply bodies. Draft ownership stays
// with the existing compose session; only the latest fill intent is retained.
import { messagePreparation, prepareCompose, prepareMessage, preparationIdentity } from './composePrep';
import { resolveInitialComposeIdentity } from '../utils/sendAsSuggestions';
import { sameReply, applyReplyFill } from '../utils/sameReply';
import { isTerminalCompose, composeSessionData } from './composeSession';

export function createReplyFillController({ getWindows, commitWindows, getContext, onError }) {
  const slots = new Map();
  const identityFor = window => {
    const { settings, mail } = getContext();
    const accounts = settings.getOrderedAccounts(mail.accounts);
    const data = composeSessionData(window);
    const initial = resolveInitialComposeIdentity({ replyTo: window.replyTo, initialData: data, accounts,
      activeAccountId: mail.activeAccountId, selectedAccountId: mail.lastSelectedAccountId });
    const accountId = accounts.find(account => account.id === initial.accountId)?.id || accounts[0]?.id || null;
    const fromAddress = (data?._accountId === accountId ? data._fromAddress : '') || initial.address
      || settings.sendAsAddresses?.[accountId] || accounts.find(account => account.id === accountId)?.email || '';
    return { accountId, fromAddress, generation: preparationIdentity({ accountId, fromAddress, accounts,
      aliases: settings.aliases || {}, sendAsAddresses: settings.sendAsAddresses }) };
  };
  const targetFor = (windows, slot, intent) => windows.find(window => window.id === slot.id && !window.detached
    && !isTerminalCompose(composeSessionData(window)) && (sameReply(window, { mode: intent.state.mode, replyTo: intent.state._fillFrom })
      || window.mode === intent.state.mode && (window.replyTo === intent.state.replyTo || window.replyTo === slot.acceptedSource)));

  const commit = (slot, intent, identity, result) => {
    const original = targetFor(getWindows(), slot, intent)?.replyTo || intent.state._fillFrom;
    const state = { ...intent.state, _fillFrom: original, _fillWindowId: slot.id };
    const prepared = { source: intent.state.replyTo, identityGeneration: identity.generation, result };
    // Only immutable proposal data and the updater's own windows are read.
    // The owning hook acknowledges an actual commit, never this evaluation.
    return commitWindows(windows => applyReplyFill(windows, state, prepared), {
      id: slot.id, mode: intent.state.mode, original,
    });
  };

  const run = async slot => {
    try {
      while (slot.intent) {
        const intent = slot.intent;
        const target = targetFor(getWindows(), slot, intent);
        if (!target) { slot.intent = null; continue; }
        const identity = identityFor(target);
        const current = () => {
          const window = targetFor(getWindows(), slot, intent);
          return Boolean(slot.intent === intent && window && identityFor(window).generation === identity.generation);
        };
        let result;
        try {
          // The phone's engine quotes the message from its own store: it has no reply_context.
          result = import.meta.env.ARIA_PHONE
            ? await prepareMessage({ replyTo: intent.state.replyTo, mode: intent.state.mode, accountId: identity.accountId }, { isCurrent: current })
            : await prepareCompose({ ...intent.request,
              ...(identity.accountId && { accountId: identity.accountId }),
              ...(identity.fromAddress && { pickedFrom: identity.fromAddress }),
            }, { isCurrent: current });
        } catch (error) {
          if (slot.intent !== intent) continue;
          const window = targetFor(getWindows(), slot, intent);
          if (!window) { slot.intent = null; continue; }
          // Retain complete bytes only for an observed identity invalidation.
          // An ordinary timeout/error is reported once, never retried here.
          if (identityFor(window).generation !== identity.generation) continue;
          slot.intent = null;
          onError?.(error);
          continue;
        }
        if (!current()) continue;
        await commit(slot, intent, identity, result);
        // Keep this window's association across an older accepted proposal,
        // even when a newer intent arrived before its actual owner commit.
        const committed = getWindows().find(window => window.id === slot.id && window.mode === intent.state.mode
          && !window.detached && !isTerminalCompose(composeSessionData(window)) && window.replyTo === intent.state.replyTo);
        if (committed) slot.acceptedSource = committed.replyTo;
        if (slot.intent !== intent) continue;
        const accepted = targetFor(getWindows(), slot, intent);
        if (!accepted) { slot.intent = null; continue; }
        if (identityFor(accepted).generation !== identity.generation) continue;
        slot.intent = null;
      }
    } catch (error) {
      slot.intent = null;
      onError?.(error);
    } finally {
      slot.running = null;
      if (slots.get(slot.id) === slot) slots.delete(slot.id);
    }
  };

  return { fill(state) {
    const target = getWindows().find(window => !window.detached && !isTerminalCompose(composeSessionData(window))
      && sameReply(window, { mode: state.mode, replyTo: state._fillFrom }));
    if (!target) return Promise.resolve();
    let request;
    try { request = messagePreparation({ replyTo: state.replyTo, mode: state.mode }); }
    catch (error) { onError?.(error); return Promise.resolve(); }
    const slot = slots.get(target.id) || { id: target.id, running: null, intent: null, acceptedSource: target.replyTo };
    slots.set(target.id, slot);
    slot.intent = { state, request };
    if (!slot.running) slot.running = run(slot);
    return slot.running;
  } };
}
