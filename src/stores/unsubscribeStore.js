import { create } from 'zustand';
import { daemonCall } from '../services/daemonClient';
import { useMailStore } from './mailStore';
import { openLink } from '../utils/editorLinks';
import { openMailtoCompose } from '../utils/mailto';

/**
 * What an unsubscribe needs, from a message (row, reader, Insights copy) or a
 * Settings > Unsubscribe sender row. Null when it has no List-Unsubscribe.
 */
export function unsubscribeTarget(source, accountId) {
  if (!source?.listUnsubscribe) return null;
  return {
    accountId: accountId || source._accountId || source.accountId || null,
    sender: source.from?.address || source.address || '',
    name: source.from?.name || source.name || '',
    listUnsubscribe: source.listUnsubscribe,
    listUnsubscribePost: source.listUnsubscribePost || null,
    authenticationResults: source.authenticationResults || null,
  };
}

/**
 * One unsubscribe flow for every surface: `request` opens the confirm dialog
 * (UnsubscribeHost), `confirm` asks the daemon (`unsubscribe` RPC), which
 * POSTs one-click itself or answers the fallback opened here. `version`
 * bumps after each attempt, and Settings > Unsubscribe asks again for that
 * account's senders and history.
 */
export const useUnsubscribeStore = create((set, get) => ({
  pending: null,
  busy: false,
  result: null,
  version: 0,

  request: target => { if (target) set({ pending: target, result: null }); },
  cancel: () => { if (!get().busy) set({ pending: null }); },
  dismissResult: () => set({ result: null }),

  confirm: async () => {
    const target = get().pending;
    if (!target || get().busy) return;
    const sender = target.name || target.sender;
    set({ busy: true });
    try {
      // Network Activity shows the one-click POST as this account's.
      const accountEmail = useMailStore.getState().accounts?.find(a => a.id === target.accountId)?.email;
      const answer = await daemonCall('unsubscribe', { ...target, accountEmail });
      if (answer?.method === 'browser') await openLink(answer.url);
      else if (answer?.method === 'mailto' && !openMailtoCompose(answer.url, target.accountId)) await openLink(answer.url);
      const kind = answer?.status === 'ok' ? 'done' : answer?.method === 'mailto' ? 'openedMailto' : 'openedBrowser';
      if (kind === 'done') useUnsubscribeSendersStore.getState().drop(target);
      set({ result: { type: kind === 'done' ? 'success' : 'info', kind, sender } });
    } catch (error) {
      console.warn('[unsubscribe] failed:', error?.message || error);
      set({ result: { type: 'error', kind: 'failed', sender } });
    } finally {
      set(state => ({ busy: false, pending: null, version: state.version + 1 }));
      // Its history (and maybe its senders) changed; the other accounts did not.
      useUnsubscribeSendersStore.getState().refresh(target.accountId);
    }
  },
}));

// The newest request per account. A reply to an older one, or one landing
// after `clear`, is dropped rather than painted over newer state.
const inFlight = new Map();
let requests = 0;

function fetchAccount(set, accountId) {
  const mine = ++requests;
  inFlight.set(accountId, mine);
  // Rows already on screen stay there while the account is asked again.
  set(state => ({ byAccount: { ...state.byAccount,
    [accountId]: { senders: [], history: [], ...state.byAccount[accountId], status: 'loading', error: '' } } }));
  Promise.all([daemonCall('unsubscribe.senders', { accountId }), daemonCall('unsubscribe.history', { accountId })])
    .then(([senders, history]) => ({
      status: 'ready', error: '', senders: Array.isArray(senders) ? senders : [], history: Array.isArray(history) ? history : [],
    }), error => ({ status: 'error', error: String(error?.message || error), senders: [], history: [] }))
    .then(entry => {
      if (inFlight.get(accountId) !== mine) return;
      inFlight.delete(accountId);
      set(state => ({ byAccount: { ...state.byAccount, [accountId]: entry } }));
    });
}

/**
 * Settings > Unsubscribe's data, one `unsubscribe.senders` +
 * `unsubscribe.history` pair per account, asked in parallel and filled in as
 * each account answers (`byAccount[id].status`: loading, ready, error).
 * It lives here rather than in the page so it outlasts a switch to another
 * Settings page or a minimize; SettingsPage clears it when it closes.
 */
export const useUnsubscribeSendersStore = create((set, get) => ({
  byAccount: {},
  /** Asks for every account not asked yet. */
  load: accountIds => accountIds.filter(id => !get().byAccount[id]).forEach(id => fetchAccount(set, id)),
  /** Asks again for one account, or every one when it is not known. */
  refresh: accountId => Object.keys(get().byAccount)
    .filter(id => !accountId || id === accountId)
    .forEach(id => fetchAccount(set, id)),
  /** Takes an unsubscribed sender off at once; the daemon leaves it out of the next answer too. */
  drop: ({ accountId, sender }) => set(({ byAccount }) => byAccount[accountId] ? { byAccount: { ...byAccount,
    [accountId]: { ...byAccount[accountId], senders: byAccount[accountId].senders.filter(s => s.address !== sender.toLowerCase()) } } } : {}),
  clear: () => { inFlight.clear(); set({ byAccount: {} }); },
}));
