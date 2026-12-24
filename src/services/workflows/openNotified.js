// Clicking a notification, on the desktop and the phone: the message it announced opens, and when a
// saved view holds that message the list and the sidebar go to that view.

import { useMailStore } from '../../stores/mailStore';
import { useSearchStore } from '../../stores/searchStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useViewStore, viewsHolding } from '../../stores/viewStore';
import { emailKey, sameMessage, selectionKey } from '../../stores/slices/unifiedHelpers';
import { openNotificationTarget } from '../../utils/notificationOpen';

// How long the message waits for the daemon to say which view it is in. Past it the message opens
// in its folder, and the list moves to the view when the answer comes.
const ANSWER_MS = 800;
// A click that launched the app comes before the search index is open, and new mail can be clicked
// before it is indexed: ask again this often, this many times.
const RETRY_MS = 1500;
const RETRIES = 20;

const wait = ms => new Promise(resolve => { setTimeout(resolve, ms); });
let clicks = 0;

/**
 * Which of the views that hold the message to show it in: the one on screen, so nobody is moved
 * without need; else the one the notification was raised for; else the first in the sidebar.
 */
const pickView = (viewIds, here, raisedFor) => [here, raisedFor].find(id => viewIds.includes(id)) ?? viewIds[0];

/** `target`: { accountId, mailbox, uid?, viewId? }, `viewId` the view the notification was raised for. */
export async function openNotified(target) {
  const mine = ++clicks;
  // A later click owns the screen: this one does nothing more.
  const current = () => mine === clicks;
  const state = useMailStore.getState();
  if (!state.accounts?.some(a => a.id === target.accountId)) return;
  // The view open at the click: the wait for a late answer leaves it for the folder.
  const here = useViewStore.getState().activeViewId;
  const inViews = target.uid != null && !useSettingsStore.getState().sidebarHidden?.views
    && !state.deleteTombstones?.has(emailKey({ uid: target.uid, _accountId: target.accountId, _mailbox: target.mailbox }));
  const asked = inViews ? viewsHolding(target) : null;
  const reply = asked && await Promise.race([asked, wait(ANSWER_MS)]);
  if (!current()) return;
  if (reply?.viewIds?.length && await openInView(target, reply, here, current)) return;
  if (!current()) return;
  // The folder is behind whatever view is open.
  if (useViewStore.getState().activeViewId) useViewStore.getState().closeView();
  const searching = useSearchStore.getState().searchActive;
  await openNotificationTarget(target, useMailStore.getState, () => current() && inFolder(target));
  if (useSearchStore.getState().searchActive && !searching) return;
  // The mail can take seconds to load: one the person left meanwhile is not followed.
  if (asked && !settled(reply) && current() && inFolder(target) && isOpen(target)) void followLater(target, asked, here, current);
}

/** Nothing more to learn: the daemon answered, or its index is turned off. */
const settled = reply => !!reply && (reply.available || reply.reason === 'off');

/** The list moves to the message's view once the daemon can say, unless the person moved on. */
async function followLater(target, asked, here, current) {
  const opened = place();
  let reply = await asked;
  for (let i = 0; i < RETRIES && !settled(reply); i++) {
    await wait(RETRY_MS);
    if (!current() || place() !== opened) return;
    reply = await viewsHolding(target);
  }
  if (!reply?.viewIds?.length || !current() || place() !== opened) return;
  if (!await openInView(target, reply, here, current) && current()) {
    useViewStore.getState().closeView();
    await openNotificationTarget(target, useMailStore.getState, () => current() && inFolder(target));
  }
}

/** The target's own folder is on screen: no view, no list of several folders. */
function inFolder({ accountId, mailbox }) {
  const { activeAccountId, activeMailbox, unifiedInbox, mailboxScope } = useMailStore.getState();
  return activeAccountId === accountId && activeMailbox === mailbox && !unifiedInbox && !mailboxScope
    && !useViewStore.getState().activeViewId;
}

/** The target is the open message, under the bare uid or the key its row has. */
function isOpen({ accountId, mailbox, uid }) {
  const state = useMailStore.getState();
  return [uid, selectionKey({ uid, _accountId: accountId, _mailbox: mailbox }, state)].includes(state.selectedEmailId);
}

/** What is on screen: folder, view, search and open message. */
function place() {
  const { activeAccountId, activeMailbox, unifiedInbox, mailboxScope, selectedEmailId } = useMailStore.getState();
  return JSON.stringify([activeAccountId, activeMailbox, unifiedInbox, mailboxScope?.paths, selectedEmailId,
    useViewStore.getState().activeViewId, useSearchStore.getState().searchActive]);
}

/**
 * Shows the view `pickView` names, with the message open in its list. False when the
 * view does not list the message (or cannot open): its folder is the place for it then. True too
 * when the person moved on meanwhile: nothing is left to do.
 */
async function openInView(target, { viewIds, messageId }, here, current) {
  const viewId = pickView(viewIds, here, target.viewId);
  const views = useViewStore.getState;
  const find = () => {
    const rows = useSearchStore.getState().searchResults;
    return rows.find(row => sameMessage(row, target, useMailStore.getState()))
      // One row stands for every folder copy of a message.
      || (messageId && rows.find(row => row._accountId === target.accountId && row.messageId === messageId));
  };
  const onScreen = views().activeViewId === viewId && !views().loading && !useSearchStore.getState().searchQuery?.trim();
  let row = onScreen ? find() : null;
  if (!row) {
    const opening = views().openView(viewId, { folder: null });
    // Read once the view closed what was open: any other mail open after it is one the person opened.
    const { selectedEmailId } = useMailStore.getState();
    // Another place, mail, folder of the view or search meanwhile: that is where the person wants to be.
    const moved = () => !current() || views().activeViewId !== viewId || views().activeFolderKey !== null
      || useMailStore.getState().selectedEmailId !== selectedEmailId || !!useSearchStore.getState().searchQuery?.trim();
    const shown = await opening;
    if (moved()) return true;
    if (!shown) return false;
    for (row = find(); !row && views().moreCursor; row = find()) {
      if (views().loadingMore) await wait(50);
      else if (!await views().loadMore() && !views().loadingMore) break;
      if (moved()) return true;
    }
    if (!row) return false;
  }
  if (useSettingsStore.getState().viewsSectionCollapsed) useSettingsStore.getState().toggleViewsSection();
  useViewStore.setState({ reveal: emailKey(row) });
  const mail = useMailStore.getState();
  await mail.selectEmail(selectionKey(row, mail), row.source, row._mailbox, null, row);
  return true;
}
