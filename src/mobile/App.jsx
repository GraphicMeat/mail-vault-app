// The mobile app (mounted by main.jsx): the account header, folder drawer, account switcher, add-account
// screen and the live message list over the mobile store (`store.js`), the message viewer on tap
// (`Viewer.jsx`), and with `?perf=1` the perf probe, whose result the engine logs as
// `MV_MOBILE {"perf":…}`. With `?probe=host:port` (perf-gate builds) it logs one
// `MV_MOBILE {"probe":…}` line: DNS + TLS to that host and a secret store round trip.
// `?ui=switcher|drawer` opens that panel at start (for screenshots); `?ui=swipe` and
// `?ui=swipe-trailing` show the first row slid open, `?ui=toast` (or `&toast=1` with another `ui`)
// the undo toast and the pending chip (display only, nothing is sent; these two in a perf-gate
// bundle only; so are `?ui=compose` (a new message), `?ui=reply` (a reply to the newest row) and
// `?ui=outbox` (the outbox sheet over two made-up unsent rows, display only)), `?ui=signin` (the
// add-account screen, which starts the Google sign-in sheet at once; `?ui=signin-close` also closes
// the sheet 20 s later, as a finished sign-in would)); `?ui=viewer` runs the scripted viewer in `viewerProbe.js`
// (perf-gate builds only: the bundle has it only when built with MV_PERF_GATE=1, and it runs only
// when the engine's ping says `perfGate`), with `&move=1` the move picker open. The `mobile.ping`
// line is logged first: scripts/mobile-run.sh waits for it.
//
// Compose (Compose.jsx) is a full-screen layer over the list or the viewer: the button at the
// bottom right starts a new message, the viewer's More sheet a reply, reply to all or forward.
// Drafts are the phone's own (local). While the account has a Drafts folder and it is open (not
// All Inboxes), that account's local drafts sit above the folder's list (DraftRows, the drafts
// list's rows, outside the virtual scroller and at most 40% of the screen), and the empty-folder
// note gives way to them; in All Inboxes, or with no Drafts folder, the drawer's Drafts row opens
// the drafts list (DraftsList.jsx). A draft reopens in Compose.
// Its Follow up entry opens the reminders list (FollowUpList.jsx); a reminder with no reply opens
// its Sent copy the way a notification tap opens a message. Its saved views (desktop's) open their
// mail in ViewResults.jsx, a row opening as a search result does.
// The header row is the menu button, the titles and the search button. The titles are the folder
// (with the message count beside it, which gives way first) over the account button and the status
// line (issues/StatusLine.jsx: checking, updated N min ago, or a failed update that is one tap to
// retry, with what waits to reach the server). Under the header, one issue row stands for every
// account that needs the user (issues/IssuesHost.jsx), then the outbox row (Outbox.jsx, while
// anything is unsent), then the local drafts (in the Drafts folder), then the list.
//
// All Inboxes keeps an account in front (compose's From), but nothing on screen names it: the
// header's account button shows the shown accounts' avatars and is named All Inboxes (desktop's
// account chooser does the same), the drawer lists no account's folders, Drafts and Follow up
// count every shown account's, and the issue row counts every shown account.
//
// Conversations (`threadMode` grouped or expandable): a list row that stands for several messages
// opens them on a screen of their own (ThreadView.jsx), under the viewer; a swipe on it acts on all
// of them.
//
// Back (Android) closes the top layer (viewer, picker, sheet, compose) through `backStack.js`.
//
// A tapped new-mail notification (`{accountId, folder, uid?}`, held by the shell) is taken on
// mount (a cold launch's tap came before the page) and on each `mobile.notification.open`: the app
// opens that account and folder and the message, or says the message is gone. `?ui=notify`
// (perf-gate only) turns notifications on and asks for the permission, for the device check.
//
// A fresh install (no accounts, tour never finished) opens the first-run tour (onboarding/) before
// anything else; Settings' Replay tour opens it again, without its account step.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { daemonCall, closeAuthSheet, listen, requestNotificationPermission, takeNotificationTap } from './transport.js';
import { useMobileStore, ALL_INBOXES } from './store.js';
import { ensureTags, followAssignments } from './tags.js';
import { ensureViews, useViewStore } from './views.js';
import { requestFields } from './fields.js';
import MessageList from './MessageList.jsx';
import Viewer from './Viewer.jsx';
import ThreadView from './ThreadView.jsx';
import ChatView from './ChatView.jsx';
import Explorer from './Explorer.jsx';
import NotesBoard from './NotesBoard.jsx';
import Insights from './Insights.jsx';
import Contacts from './Contacts.jsx';
import AddAccount from './AddAccount.jsx';
import AccountSwitcher, { Avatar, hasIssue } from './AccountSwitcher.jsx';
import IssuesHost from './issues/IssuesHost.jsx';
import GraphImapBanner from './GraphImapBanner.jsx';
import LifecycleNotes from './LifecycleNotes.jsx';
import { FocusLock, FocusSheet, useFocus } from './FocusSession.jsx';
import FolderTabs from './FolderTabs.jsx';
import { usePrivacyOn, loadPrivacyNames } from './privacy.jsx';
import TourPrompts from './onboarding/TourPrompts.jsx';
import MailArrival from './MailArrival.jsx';
import HideViewMailSheet, { hiddenViewIds, foldersLessHidden, unreadLessHidden } from './HideViewMailSheet.jsx';
import ShortcutsSheet from './ShortcutsSheet.jsx';
import { useShortcuts, READER_SHORTCUTS } from './shortcuts.js';
import { popTopLayer } from './backStack.js';
import StatusLine from './issues/StatusLine.jsx';
import FolderDrawer from './FolderDrawer.jsx';
import { sidebarSelection } from '../utils/sidebarSelection.js';
import { folderLabel, draftsFolder } from './folders.js';
import { runPerfGate } from './perf.js';
import { useT } from './i18n.js';
import { SETTINGS_LAYER, useBackLayer } from './backStack.js';
import EdgeZone from './gestures/EdgeZone.jsx';
import { neighborRow } from './gestures/neighbors.js';
import KeepDock from './KeepDock.jsx';
import Toasts from './Toasts.jsx';
import { resetPageZoom } from './pageZoom.js';
import { askNotificationsOnce } from './notifyAsk.js';
import Compose from './Compose.jsx';
import OutboxRow from './Outbox.jsx';
import DraftsList, { DraftRows } from './DraftsList.jsx';
import FollowUpList from './FollowUpList.jsx';
import ViewResults from './ViewResults.jsx';
import Settings from './Settings.jsx';
import Search from './Search.jsx';
import Premium from './Premium.jsx';
import Onboarding from './onboarding/Onboarding.jsx';
import KeyboardLayer from './KeyboardLayer.jsx';
import { combinedSync } from './syncSummary.js';
import { mobileOnboardingSteps, onboardingGate } from './onboarding/steps.js';
import { startPremiumSync } from './premium.js';
import MovePicker from './MovePicker.jsx';
import Sheet from './Sheet.jsx';
import { rowUids } from './prefs.js';
import { Network } from 'lucide-react';
import ListHeader from './ListHeader.jsx';
import SelectionHeader from './selection/SelectionHeader.jsx';
import SelectionBar from './selection/SelectionBar.jsx';
import { useSelection } from './selection/selectionStore.js';
import { visibleAccounts, markReadPlan, afterDeletePick } from './prefs.js';
import { Button } from '../components/ui/Button.jsx';
import { ChevronDownIcon, ComposeIcon } from './icons.jsx';
import { splitMode, useSplit } from './layout.js';

function logLine(payload) {
  const line = `MV_MOBILE ${JSON.stringify(payload)}`;
  console.log(line);
  // The shell copies the line to the platform log (unified log on iOS, logcat on Android).
  window.__TAURI__?.core?.invoke('mobile_log', { line }).catch(() => {});
}

const errorOf = (err) => ({ code: err?.code ?? null, message: err?.message ?? String(err) });

const QUERY = new URLSearchParams(window.location.search);
const PERF = QUERY.get('perf') === '1';
const START_PANEL = ['switcher', 'drawer'].includes(QUERY.get('ui')) ? QUERY.get('ui') : null;
// `?ui=viewer` (viewerProbe.js): a scripted viewer for screenshots, the timing of large opens
// and the on-device network proof. Perf-gate builds only: the engine's ping says which.
const VIEWER_SCRIPT = QUERY.get('ui') === 'viewer';
// Screenshot-only hooks: a perf-gate bundle only (build constant, see vite.mobile.config.js).
const PERF_BUILD = import.meta.env.MV_PERF_GATE === '1';
const DEMO_SWIPE = (PERF_BUILD && { swipe: { index: 0, side: 'leading' }, 'swipe-trailing': { index: 0, side: 'trailing' } }[QUERY.get('ui')]) || null;
const DEMO_TOAST = PERF_BUILD && (QUERY.get('ui') === 'toast' || QUERY.get('toast') === '1');
const DEMO_MOVE = VIEWER_SCRIPT && QUERY.get('move') === '1';
const DEMO_COMPOSE = (PERF_BUILD && { compose: 'new', reply: 'reply' }[QUERY.get('ui')]) || null;
const DEMO_OUTBOX = PERF_BUILD && QUERY.get('ui') === 'outbox';
// `?ui=keep` (perf-gate only): kept emails staged in the dock, one group open over the viewer (keepDemo.js).
const DEMO_KEEP = PERF_BUILD && QUERY.get('ui') === 'keep';
// `?ui=drafts` (perf-gate only): the drafts list over two saved drafts of the seed account.
const DEMO_DRAFTS = PERF_BUILD && QUERY.get('ui') === 'drafts';
// `?ui=settings` (perf-gate only): the settings screen open, for screenshots.
const DEMO_SETTINGS = PERF_BUILD && QUERY.get('ui') === 'settings';
// `?ui=search` (perf-gate only): the search layer, with `&q=word` already typed; `?ui=premium`: the
// paywall open. Both for the store screenshots (scripts/mobile-store-shots.sh).
const DEMO_SEARCH = PERF_BUILD && QUERY.get('ui') === 'search';
const DEMO_SEARCH_QUERY = (DEMO_SEARCH && QUERY.get('q')) || '';
const DEMO_PREMIUM = PERF_BUILD && QUERY.get('ui') === 'premium';
// `?ui=signin` / `?ui=signin-close` (perf-gate only): the device check of the sign-in sheet. No
// credentials are ever entered; the close variant proves `mobile_auth_close` takes the sheet down.
const DEMO_SIGNIN = (PERF_BUILD && { signin: 'open', 'signin-close': 'close' }[QUERY.get('ui')]) || null;
// `?ui=notify` (perf-gate only): notifications on and the permission asked, as the Settings
// screen will (the device check of background fetch). With `&imap=127.0.0.1:port&smtp=port` it
// first adds a password account on that local mock server (perf-gate shells allow plaintext to
// loopback only).
const DEMO_NOTIFY = PERF_BUILD && QUERY.get('ui') === 'notify';
// The first-run tour never runs under the perf probe, the device probe or a `?ui=` screen hook:
// those start on a fresh engine and expect the add-account screen or the list.
const NO_TOUR = PERF || QUERY.has('ui') || QUERY.has('probe');
let demoComposeStarted = false;
let viewerScriptStarted = false;
let demoKeepStarted = false;
let perfStarted = false;

// One probe per launch, even if the list loads twice (a retry after a failed first page).
async function perfRun() {
  if (perfStarted) return;
  perfStarted = true;
  let result;
  try {
    result = await runPerfGate();
  } catch (err) {
    result = { pass: false, reasons: [`probe failed: ${errorOf(err).message}`], webview: navigator.userAgent };
  }
  try {
    await daemonCall('mobile.perf.report', result);
  } catch (err) {
    logLine({ error: errorOf(err) });
  }
}

const PROBE = QUERY.get('probe');

// Device proof for the core link: the engine resolves and handshakes through core's TLS seam,
// then sets, reads and deletes a dummy secret (booleans only, never the value).
async function probeRun(target) {
  const at = target.lastIndexOf(':');
  const host = target.slice(0, at);
  const port = Number(target.slice(at + 1));
  const out = {};
  try {
    Object.assign(out, await daemonCall('mobile.debug.probe', { host, port }));
  } catch (err) {
    out.error = errorOf(err);
  }
  try {
    out.secrets = await daemonCall('mobile.debug.secretsRoundTrip');
  } catch (err) {
    out.secrets = { error: errorOf(err) };
  }
  logLine({ probe: out });
}

/** How long a pull-to-refresh spinner waits for the engine's sync state before giving up. */
const REFRESH_SPIN_MS = 20_000;

/**
 * The header's account button: the account in front (avatar, address, chevron), or in All
 * Inboxes the shown accounts' avatars (at most three, then how many more) and the chevron, so the
 * line under the title never repeats it. Its name says which, and it opens the accounts.
 */
function AccountButton({ account, allInboxes, shownAccounts, onOpen }) {
  const t = useT();
  const shown = shownAccounts.slice(0, 3);
  const more = shownAccounts.length - shown.length;
  return (
    <Button
      variant="ghost"
      size="touch"
      className="mv-header__account justify-start"
      aria-label={t('mobile.switcher.open', { email: allInboxes ? t('sidebar.allInboxes') : account.email })}
      onClick={onOpen}
    >
      {allInboxes ? (
        <span className="mv-header__avatars" aria-hidden="true">
          {shown.map((a) => <Avatar key={a.id} account={a} small issue={hasIssue(a)} />)}
          {more > 0 && <span className="mv-header__more">+{more}</span>}
        </span>
      ) : (
        <>
          <Avatar account={account} small issue={hasIssue(account)} />
          <span className="mv-header__email" dir="auto">{account.email}</span>
        </>
      )}
      <ChevronDownIcon className="mv-header__chevron" />
    </Button>
  );
}

function App() {
  const t = useT();
  // A wide screen (the open iPhone Duo) splits as Mail does: list left, open message docked right,
  // or the list above and the message below (desktop's reading pane below the list, `layoutMode`).
  const split = useSplit();
  const pane = splitMode(split, useMobileStore((s) => s.prefs));
  const status = useMobileStore((s) => s.status);
  const accounts = useMobileStore((s) => s.accounts);
  const activeAccountId = useMobileStore((s) => s.activeAccountId);
  const folders = useMobileStore((s) => s.folders);
  const activeFolder = useMobileStore((s) => s.activeFolder);
  const unread = useMobileStore((s) => s.unread);
  const list = useMobileStore((s) => s.list);
  // In All Inboxes the header and the pull spinner follow every account's pass, not only the one
  // in front: syncing until all are done, a failed one shown as the account's own would be.
  const syncState = useMobileStore((s) => s.syncState);
  // A hidden account (Settings > Accounts, or hidden on the desktop) stays out of the switcher,
  // the drawer and All Inboxes.
  // In Customize Sidebar's order (`accountOrder`); All Inboxes can be hidden there (`sidebarHidden`).
  const accountOrder = useMobileStore((s) => s.prefs.accountOrder);
  const allInboxesHidden = useMobileStore((s) => s.prefs.sidebarHidden?.allInboxes === true);
  const shownAccounts = useMemo(() => visibleAccounts(accounts, accountOrder), [accounts, accountOrder]);
  const sync = useMemo(() => {
    const ids = activeFolder === ALL_INBOXES ? shownAccounts.map((a) => a.id) : activeAccountId ? [activeAccountId] : [];
    return combinedSync(syncState, ids);
  }, [syncState, shownAccounts, activeFolder, activeAccountId]);

  const [listState, setListState] = useState('loading'); // 'loading' | 'ready' | 'failed'
  const [panel, setPanel] = useState(null); // null | 'switcher' | 'drawer' | 'add'
  const [open, setOpen] = useState(null);
  // The conversation on screen ({ row, accountId, folder }): its head row, where it lives.
  const [thread, setThread] = useState(null);
  // A message opened from another account (a search result in All accounts) moves within that
  // account's folders: they are read for it, so Move offers them.
  const [otherFolders, setOtherFolders] = useState(null); // { accountId, folders }
  const openAccount = open?.accountId ?? null;
  useEffect(() => {
    if (!openAccount || openAccount === activeAccountId) return undefined;
    let live = true;
    daemonCall('mobile.folders.list', { accountId: openAccount }).then(
      (reply) => { if (live) setOtherFolders({ accountId: openAccount, folders: reply?.folders ?? [] }); },
      () => { if (live) setOtherFolders({ accountId: openAccount, folders: [] }); },
    );
    return () => { live = false; };
  }, [openAccount, activeAccountId]);
  const [compose, setCompose] = useState(null); // { key, accountId, mode, original?, draftId? }
  const [draftsOpen, setDraftsOpen] = useState(DEMO_DRAFTS);
  const [followUpsOpen, setFollowUpsOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(DEMO_SETTINGS);
  const [searchOpen, setSearchOpen] = useState(DEMO_SEARCH);
  const pending = useMobileStore((s) => s.pending);
  const drafts = useMobileStore((s) => s.drafts);
  const followUps = useMobileStore((s) => s.followUps);
  const [pulled, setPulled] = useState(false);
  const [total, setTotal] = useState(null);
  const [perfGate, setPerfGate] = useState(false);
  const [tap, setTap] = useState(null); // a notification tap waiting for the app to be ready

  // Stable: the store's actions never change, so this never re-runs the mount effect below.
  // (`getState()` itself returns a new object after every `set`; it must not be a dependency.)
  const start = useCallback(() => {
    useMobileStore.getState().init({ sync: !PERF }).catch((err) => logLine({ error: errorOf(err) }));
  }, []);

  // Once per mount: the ping line scripts wait for, the optional device probe, and the first load.
  useEffect(() => {
    daemonCall('mobile.ping').then(
      (ping) => {
        logLine({ ping });
        setPerfGate(ping?.perfGate === true);
      },
      (err) => logLine({ error: errorOf(err) }),
    );
    if (PROBE) probeRun(PROBE);
    start();
    // The local labels, once: rows and the viewer only ask for their own (tags.js).
    ensureTags();
    // And the saved views, for the drawer (views.js).
    ensureViews();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Premium: read at launch, re-checked on return to the app, live on `mobile.premium.changed`.
  useEffect(() => (PERF ? undefined : startPremiumSync()), []);

  // Tags an auto-tag rule assigns show on the rows on screen (tags.js).
  useEffect(() => (PERF ? undefined : followAssignments()), []);

  // Notification taps: the shell's held one on mount, then each one it announces. Taking it is
  // what opens it, so a tap announced and also taken on mount opens once.
  useEffect(() => {
    if (PERF) return undefined;
    let live = true;
    const take = () => {
      takeNotificationTap().then(
        (next) => {
          if (live && next) {
            logLine({ notificationOpen: 'taken' });
            setTap(next);
          }
        },
        (err) => logLine({ error: errorOf(err) }),
      );
    };
    take();
    let off = () => {};
    try {
      off = listen('mobile.notification.open', take);
    } catch {
      // No event bridge (not in the shell): the mount take is all there is.
    }
    return () => { live = false; off(); };
  }, []);

  useEffect(() => {
    if (!DEMO_NOTIFY || status !== 'ready') return;
    (async () => {
      logLine({ demo: 'notify-start' });
      const imap = QUERY.get('imap');
      if (imap) {
        const at = imap.lastIndexOf(':');
        const host = imap.slice(0, at);
        const added = await useMobileStore.getState().addAccount({
          email: 'device-check@example.test', password: 'device-check', imapHost: host, imapPort: Number(imap.slice(at + 1)),
          security: 'none', smtpHost: host, smtpPort: Number(QUERY.get('smtp')), smtpSecurity: 'starttls',
        });
        logLine({ demo: 'notify-account', ok: added.ok, code: added.code ?? null });
      }
      // The prompt answers only once someone taps it: not waited for.
      requestNotificationPermission().then(
        (permission) => logLine({ demo: 'notify-permission', permission }),
        (err) => logLine({ demo: 'notify-permission', error: errorOf(err) }),
      );
      const settings = await daemonCall('mobile.settings.set', { notifications: 'on' }).catch((err) => ({ error: errorOf(err) }));
      logLine({ demo: 'notify', settings });
    })();
  }, [status]);

  // The open folder's first page decides between the list, a spinner and a retry.
  const loadList = useCallback(() => {
    if (!list) return;
    setListState('loading');
    list.ensure(0).then(
      () => setListState('ready'),
      (err) => {
        logLine({ error: errorOf(err) });
        setListState('failed');
      },
    );
  }, [list]);
  useEffect(loadList, [loadList]);

  useEffect(() => {
    if (!list) return undefined;
    const update = () => setTotal(list.total);
    update();
    return list.subscribe(update);
  }, [list]);

  useEffect(() => {
    if (PERF && listState === 'ready') perfRun();
  }, [listState]);

  useEffect(() => {
    if (status === 'ready' && START_PANEL && listState === 'ready') setPanel((p) => p ?? START_PANEL);
  }, [status, listState]);

  useEffect(() => {
    // MV_PERF_GATE is a build constant (vite.mobile.config.js): a shipping bundle drops this branch
    // and with it the probe module.
    if (import.meta.env.MV_PERF_GATE !== '1') return;
    if (!VIEWER_SCRIPT || !perfGate || viewerScriptStarted || status !== 'ready' || listState !== 'ready' || !list) return;
    viewerScriptStarted = true;
    const openRow = (row) => {
      setOpen({ row, ...useMobileStore.getState().placeOf(row) });
    };
    import('./viewerProbe.js')
      .then(({ runViewerProbe }) => runViewerProbe({ query: QUERY, list, open: openRow, close: () => setOpen(null), log: logLine }))
      .catch((err) => logLine({ error: errorOf(err) }));
  }, [perfGate, status, listState, list]);

  useEffect(() => {
    if (import.meta.env.MV_PERF_GATE !== '1') return;
    if (!DEMO_KEEP || demoKeepStarted || status !== 'ready' || listState !== 'ready' || !list) return;
    demoKeepStarted = true;
    const store = useMobileStore.getState();
    import('./keepDemo.js')
      .then(({ stageKeepDemo }) => stageKeepDemo({
        list, placeOf: store.placeOf, log: logLine,
        openRow: (row) => setOpen({ row, ...useMobileStore.getState().placeOf(row) }),
      }))
      .catch((err) => logLine({ error: errorOf(err) }));
  }, [status, listState, list]);

  useEffect(() => {
    if (DEMO_TOAST && status === 'ready') useMobileStore.setState({ undo: { id: -1, kind: 'delete', count: 1, target: null }, pending: 2 });
  }, [status]);

  useEffect(() => {
    if (!DEMO_COMPOSE || demoComposeStarted || status !== 'ready' || listState !== 'ready' || !list) return;
    demoComposeStarted = true;
    const row = list.rowAt(0);
    const { accountId, folder } = useMobileStore.getState().placeOf(row);
    setCompose(DEMO_COMPOSE === 'reply' && row
      ? { key: 1, accountId, mode: 'reply', original: { folder, uid: row.uid, dateMs: row.dateMs } }
      : { key: 1, accountId, mode: 'new' });
    // The line scripts/mobile-run.sh can wait for before its screenshot (the reply's prepare is in).
    setTimeout(() => logLine({ demo: DEMO_COMPOSE }), 2000);
  }, [status, listState, list]);

  useEffect(() => {
    if (!DEMO_OUTBOX || status !== 'ready') return;
    const accountId = useMobileStore.getState().activeAccountId;
    useMobileStore.setState({
      outbox: [
        { id: 'demo-1', accountId, subject: 'Quarterly numbers', state: 'uncertain', lastError: 'TIMEOUT' },
        { id: 'demo-2', accountId, subject: 'Lunch on Friday?', state: 'queued', lastError: null },
      ],
    });
    setTimeout(() => logLine({ demo: 'outbox' }), 1000);
  }, [status]);

  useEffect(() => {
    if (!DEMO_DRAFTS || status !== 'ready') return;
    // Two real drafts of the seed account (perf-gate data only), saved once.
    (async () => {
      const accountId = useMobileStore.getState().activeAccountId;
      const have = await daemonCall('mobile.drafts.list').catch(() => []);
      if (!have.some((d) => d.accountId === accountId)) {
        const base = { accountId, cc: '', bcc: '', inReplyTo: '', references: '', attachments: [] };
        await daemonCall('mobile.drafts.save', { ...base, to: 'grace@example.test', subject: 'Notes from Tuesday', text: 'Here are the notes.' }).catch(() => {});
        await daemonCall('mobile.drafts.save', { ...base, to: '', subject: '', text: 'Remember to' }).catch(() => {});
      }
      await useMobileStore.getState().loadDrafts();
      setTimeout(() => logLine({ demo: 'drafts' }), 1000);
    })();
  }, [status]);

  // Back in the foreground: sync the open folder (unless `refreshOnLaunch` is off: then only a
  // pull syncs). Either way the engine hears it: it listens for new mail only while the app is in
  // front.
  useEffect(() => {
    if (PERF) return undefined;
    const onVisible = () => {
      const store = useMobileStore.getState();
      const visible = document.visibilityState === 'visible';
      store.appState(visible, visible);
      if (visible && store.prefs.refreshOnLaunch !== false) store.refresh();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, []);

  // Desktop's automatic refresh (`refreshInterval`, minutes; 0 never): the open folder syncs this
  // often while the app is in front. In the background the system schedules the runs.
  const refreshInterval = useMobileStore((s) => s.prefs.refreshInterval);
  useEffect(() => {
    if (PERF || !(refreshInterval > 0)) return undefined;
    const timer = setInterval(() => {
      if (document.visibilityState !== 'hidden') useMobileStore.getState().refresh();
    }, refreshInterval * 60 * 1000);
    return () => clearInterval(timer);
  }, [refreshInterval]);

  // The pull spinner ends when the engine reports the pass done (or failed), or after a timeout.
  useEffect(() => {
    if (!pulled) return undefined;
    if (sync && sync.state !== 'syncing' && sync.at > pulled) setPulled(false);
    const timer = setTimeout(() => setPulled(false), REFRESH_SPIN_MS);
    return () => clearTimeout(timer);
  }, [pulled, sync]);

  // One spinner at a time: a pull while the header already says it is checking adds no spinner of
  // its own, only a passing notice; the pull's spinner gives way once the header's takes over
  // (`refreshing`). The pull still asks: the running pass may be another folder or account's.
  const syncRef = useRef(sync);
  syncRef.current = sync;
  const onRefresh = useCallback(() => {
    if (syncRef.current?.state === 'syncing') useMobileStore.getState().showNotice('mobile.status.alreadyChecking');
    else setPulled(Date.now());
    useMobileStore.getState().refresh();
  }, []);
  // Every path that opens a message comes here: it marks the message read as `markAsReadMode`
  // says (at once; after `markAsReadDelay` seconds, below; or never: the toolbar does it).
  const show = useCallback((row, index, place) => {
    const s = useMobileStore.getState();
    if (markReadPlan(s.prefs).now) {
      s.markSeen(place.accountId, place.folder, row);
      setOpen({ row: row.seen ? row : { ...row, seen: true }, index, ...place });
    } else {
      setOpen({ row, index, ...place });
    }
  }, []);
  // The viewer keeps the account and folder the row was opened from (in All Inboxes, the row's
  // own), whatever the list does next.
  // A conversation's row opens the conversation; any other row, its message.
  const onOpen = useCallback((row, index) => {
    const place = useMobileStore.getState().placeOf(row);
    if (row.threadCount > 1) setThread({ row, ...place });
    else show(row, index, place);
  }, [show]);
  const onOpenMember = useCallback((row) => {
    show(row, undefined, useMobileStore.getState().placeOf(row));
  }, [show]);
  const closeThread = useCallback(() => setThread(null), []);
  // `markAsReadMode` delay: still open after the delay, it is read.
  useEffect(() => {
    if (!open || open.row.seen) return undefined;
    const plan = markReadPlan(useMobileStore.getState().prefs);
    if (!plan.afterMs) return undefined;
    const { accountId, folder, row } = open;
    const timer = setTimeout(() => {
      useMobileStore.getState().markSeen(accountId, folder, row);
      setOpen((o) => (o && o.accountId === accountId && o.folder === folder && o.row.uid === row.uid ? { ...o, row: { ...o.row, seen: true } } : o));
    }, plan.afterMs);
    return () => clearTimeout(timer);
  }, [open]);
  const onClose = useCallback(() => setOpen(null), []);
  // A page left pinch-zoomed by the message goes back to its own scale once the message closes.
  useEffect(() => {
    if (!open) resetPageZoom();
  }, [open]);
  // `confirmBeforeDelete`: a delete asks first ({ run } while the question shows). A delete or move
  // of a conversation of several messages always asks, with their count ({ run, kind, count }):
  // the swipe acts on every message of it, those merged in by subject too.
  const [askDelete, setAskDelete] = useState(null);
  const confirmThen = useCallback((run) => {
    if (useMobileStore.getState().prefs.confirmBeforeDelete) setAskDelete({ run });
    else run();
  }, []);
  // A swipe's Move: the folder picker for that row ({ row, accountId, folder, folders }).
  const [moving, setMoving] = useState(null);
  const closePanel = useCallback(() => setPanel(null), []);

  // A tap opens its account and folder, then the message: from the list's first page (asked
  // again once, in case the page held is older than the run that found the mail). A message no
  // longer there says so; a summary's tap (no uid) stops at the folder.
  useEffect(() => {
    if (!tap || status !== 'ready') return;
    setTap(null);
    (async () => {
      const store = useMobileStore.getState();
      if (!(await store.openAt(tap.accountId, tap.folder))) return;
      setPanel(null);
      setDraftsOpen(false);
      setFollowUpsOpen(false);
      // Settings sits above the viewer: the message would open underneath it.
      setSettingsOpen(false);
      setOpen(null);
      setThread(null);
      if (tap.uid == null) return;
      const { list, activeAccountId, activeFolder } = useMobileStore.getState();
      if (!list || activeAccountId !== tap.accountId || activeFolder !== tap.folder) return;
      let index = -1;
      try {
        await list.ensure(0);
        index = list.indexOfUid(tap.uid);
        if (index < 0) {
          list.invalidate(null, 0);
          await list.ensure(0);
          index = list.indexOfUid(tap.uid);
        }
      } catch (err) {
        logLine({ error: errorOf(err) });
      }
      let row = index >= 0 ? list.rowAt(index) : undefined;
      let found = Boolean(row && row.uid === tap.uid);
      if (!found) {
        // A message off the held page (a long folder, flat or not) or, in the list of
        // conversations, one whose conversation has a newer message is no row of its own: the
        // engine finds it by uid.
        try {
          const reply = await daemonCall('mobile.messages.thread', { accountId: tap.accountId, folder: tap.folder, uid: tap.uid });
          row = reply?.rows?.find((r) => r.uid === tap.uid);
          found = Boolean(row);
          index = -1;
        } catch (err) {
          logLine({ error: errorOf(err) });
        }
      }
      logLine({ notificationOpen: found ? 'message' : 'gone' });
      // The message itself, even when it heads a conversation.
      if (found) show(row, index >= 0 ? index : undefined, useMobileStore.getState().placeOf(row));
      else useMobileStore.getState().showNotice('mobile.viewer.gone');
    })();
  }, [tap, status, show]);
  useBackLayer(Boolean(thread), closeThread, '.mv-thread');
  // Only a full-screen viewer is what the edge swipe drags; a docked one stays, and the swipe opens the drawer.
  useBackLayer(Boolean(open), onClose, () => document.querySelector('.mv-viewer:not([data-mv-docked])'));
  useBackLayer(Boolean(panel), closePanel);

  // A swipe runs the action its side is set to (`swipeLeftAction` / `swipeRightAction`), from the
  // list or from search. `done(kind, target)`, when given, hears when the action really runs:
  // after the delete question (`confirmBeforeDelete`), after a folder is picked for a move;
  // never for a question cancelled or a picker closed.
  const onSwipe = useCallback((kind, row, done) => {
    const s = useMobileStore.getState();
    const place = s.placeOf(row);
    if (kind === 'move') {
      setMoving({ row, ...place, done, folders: place.accountId === s.activeAccountId ? s.folders : null });
      if (place.accountId !== s.activeAccountId) {
        daemonCall('mobile.folders.list', { accountId: place.accountId }).then(
          (reply) => setMoving((m) => (m && m.row === row ? { ...m, folders: reply?.folders ?? [] } : m)),
          () => setMoving((m) => (m && m.row === row ? { ...m, folders: [] } : m)),
        );
      }
      return;
    }
    const uids = rowUids(row);
    const run = () => {
      s.act(kind, { ...place, uids });
      done?.(kind);
    };
    if (kind === 'delete' && uids.length > 1) setAskDelete({ run, kind, count: uids.length });
    else if (kind === 'delete') confirmThen(run);
    else run();
  }, [confirmThen]);
  const onSwipeMove = useCallback((target) => {
    if (!moving) return;
    const { accountId, folder, row, done } = moving;
    const uids = rowUids(row);
    const run = () => {
      useMobileStore.getState().act('move', { accountId, folder, uids, target });
      done?.('move', target);
    };
    setMoving(null);
    if (uids.length > 1) setAskDelete({ run, kind: 'move', count: uids.length });
    else run();
  }, [moving]);
  const closeMoving = useCallback(() => setMoving(null), []);
  // The row wheel (quickActions/RowWheel.jsx) runs through the swipe's paths; the rest are here:
  // a move to a folder it names (Junk, a saved folder) asks for a conversation's count as a swipe's
  // Move does, and a reply opens compose on that row's own account and folder.
  const onRowMove = useCallback((row, target) => {
    const s = useMobileStore.getState();
    const place = s.placeOf(row);
    const uids = rowUids(row);
    const run = () => s.act('move', { ...place, uids, target });
    if (uids.length > 1) setAskDelete({ run, kind: 'move', count: uids.length });
    else run();
  }, []);
  const onRowCompose = useCallback((mode, row) => {
    const place = useMobileStore.getState().placeOf(row);
    if (!place.accountId) return;
    setCompose({ key: Date.now(), accountId: place.accountId, mode, original: { folder: place.folder, uid: row.uid, dateMs: row.dateMs } });
  }, []);
  // Multi-select (selection/): from the wheel's Select (that row ticked) or the header's Select; Back
  // and Escape leave it, and so does another folder. Its delete asks once with the count.
  const selecting = useSelection((s) => s.active);
  const endSelect = useCallback(() => useSelection.getState().end(), []);
  useBackLayer(selecting, endSelect);
  useEffect(() => { useSelection.getState().end(); }, [activeAccountId, activeFolder]);
  const onSelectRow = useCallback((row) => {
    useSelection.getState().begin([{ row, place: useMobileStore.getState().placeOf(row) }]);
  }, []);
  const beginSelect = useCallback(() => useSelection.getState().begin([]), []);
  const confirmBulk = useCallback((count, run) => setAskDelete({ run, kind: 'delete', count }), []);
  const rowWheel = useMemo(
    () => ({ onAction: onSwipe, onMove: onRowMove, onCompose: onRowCompose, onSelect: onSelectRow }),
    [onSwipe, onRowMove, onRowCompose, onSelectRow],
  );
  // The other lists of message rows (search, a view, a conversation, the chat view) cannot select,
  // so their wheel has no Select wedge.
  const listWheel = useMemo(
    () => ({ onAction: onSwipe, onMove: onRowMove, onCompose: onRowCompose }),
    [onSwipe, onRowMove, onRowCompose],
  );
  const onViewerAction = useCallback((kind) => {
    if (!open) return undefined;
    return useMobileStore.getState().act(kind, { accountId: open.accountId, folder: open.folder, uids: [open.row.uid] });
  }, [open]);
  const onViewerMove = useCallback((target) => {
    if (!open) return;
    useMobileStore.getState().act('move', { accountId: open.accountId, folder: open.folder, uids: [open.row.uid], target });
    setOpen(null);
  }, [open]);
  // Delete closes the message and opens the row `afterDeleteSelect` names (the one below, the one
  // above, or none: back to the list); in All Inboxes with `afterDeleteSameAccount`, the nearest
  // that way of the deleted one's account. The delete keeps its own undo toast either way; undo puts
  // the row back in the list (the viewer stays where it is). Moving on with another delete or move
  // sends this one first.
  const deleteOpen = useCallback(() => {
    if (!open) return;
    const s = useMobileStore.getState();
    const { accountId, folder } = open;
    const list = s.listShowing(accountId, folder);
    // Where the message is now: the list may have moved since it was opened (new mail, an undo).
    const key = list ? list.keyFor(accountId, open.row.uid) : null;
    const index = list ? list.indexOf(key) : -1;
    const sameAccount = s.prefs.afterDeleteSameAccount === true && s.activeFolder === ALL_INBOXES ? accountId : null;
    const pick = list
      ? afterDeletePick(s.prefs.afterDeleteSelect, index, (i) => list.rowAt(i), (r) => list.keyFor(r.accountId, r.uid) === key, sameAccount)
      : undefined;
    s.act('delete', { accountId, folder, uids: [open.row.uid] });
    if (pick) {
      // In All Inboxes the next row can be another account's. A row below moves up into the
      // deleted one's place, so its index is one less once it is gone.
      show(pick.row, pick.index > index ? pick.index - 1 : pick.index, s.placeOf(pick.row));
    } else {
      setOpen(null);
    }
  }, [open, show]);
  const onViewerDelete = useCallback(() => confirmThen(deleteOpen), [confirmThen, deleteOpen]);
  // A swipe on the viewer's header: the next or previous message of the list it was opened from.
  // False when there is no neighbour: the viewer slides the message it slid away back.
  const stepOpen = useCallback((dir) => {
    if (!open) return false;
    const s = useMobileStore.getState();
    const near = neighborRow(s.listShowing(open.accountId, open.folder), open.accountId, open.row.uid, dir);
    if (!near) return false;
    show(near.row, near.index, s.placeOf(near.row));
    return true;
  }, [open, show]);
  // `still`: the edge swipe pulls the drawer out by hand, so it mounts at once (before the swipe
  // places it) and skips its entrance.
  const [drawerStill, setDrawerStill] = useState(false);
  const openDrawer = useCallback(() => {
    setDrawerStill(false);
    setPanel('drawer');
    ensureViews();
    useViewStore.getState().loadCounts();
  }, []);
  const pullDrawer = useCallback(() => {
    flushSync(() => {
      setDrawerStill(true);
      setPanel('drawer');
    });
    ensureViews();
    useViewStore.getState().loadCounts();
  }, []);
  const onNewMessage = useCallback(() => {
    const { activeAccountId: accountId } = useMobileStore.getState();
    if (accountId) setCompose({ key: Date.now(), accountId, mode: 'new' });
  }, []);
  // Help's bug report: a new message to the developer with the system info (BugReport.jsx).
  const onBugEmail = useCallback((prefill) => {
    const { activeAccountId: accountId } = useMobileStore.getState();
    if (accountId) setCompose({ key: Date.now(), accountId, mode: 'new', prefill });
  }, []);
  // `starter`: a quick reply or an AI summary the body opens with (Viewer.jsx).
  const onViewerCompose = useCallback((mode, starter) => {
    if (!open) return;
    setCompose({
      key: Date.now(),
      accountId: open.accountId,
      mode,
      original: { folder: open.folder, uid: open.row.uid, dateMs: open.row.dateMs },
      ...(typeof starter === 'string' && starter ? { starter } : {}),
    });
  }, [open]);
  const closeCompose = useCallback(() => {
    setCompose(null);
    // A draft may have been saved, sent or deleted: the drawer count and the list follow.
    useMobileStore.getState().loadDrafts();
  }, []);
  const onDrafts = useCallback(() => {
    setPanel(null);
    setDraftsOpen(true);
  }, []);
  const closeDrafts = useCallback(() => setDraftsOpen(false), []);
  const onFollowUps = useCallback(() => {
    setPanel(null);
    setFollowUpsOpen(true);
  }, []);
  const closeFollowUps = useCallback(() => setFollowUpsOpen(false), []);
  // Notes to Self (NotesBoard.jsx), from the drawer; a card opens its message over it.
  const [notesOpen, setNotesOpen] = useState(false);
  const onNotes = useCallback(() => { setPanel(null); setNotesOpen(true); }, []);
  const closeNotes = useCallback(() => setNotesOpen(false), []);
  useBackLayer(notesOpen, closeNotes);
  // Insights (Insights.jsx), from the drawer; a message opens as a notification tap does.
  const [insightsOpen, setInsightsOpen] = useState(false);
  const onInsights = useCallback(() => { setPanel(null); setInsightsOpen(true); }, []);
  const closeInsights = useCallback(() => setInsightsOpen(false), []);
  useBackLayer(insightsOpen, closeInsights);
  const onOpenInsight = useCallback((place) => { setInsightsOpen(false); setTap(place); }, []);
  // Contacts (Contacts.jsx), from the drawer; an address starts a new message to it.
  const [contactsOpen, setContactsOpen] = useState(false);
  const onContacts = useCallback(() => { setPanel(null); setContactsOpen(true); }, []);
  const closeContacts = useCallback(() => setContactsOpen(false), []);
  useBackLayer(contactsOpen, closeContacts);
  const onEmailContact = useCallback((address) => {
    const { activeAccountId: accountId } = useMobileStore.getState();
    if (accountId) setCompose({ key: Date.now(), accountId, mode: 'new', prefill: { to: address } });
  }, []);
  const onOpenNote = useCallback((row) => { if (row) setOpen({ row, ...useMobileStore.getState().placeOf(row) }); }, []);
  // A saved view from the drawer: its mail in a layer of its own (ViewResults.jsx).
  const [openView, setOpenView] = useState(null);
  const onView = useCallback((view) => {
    setPanel(null);
    setOpenView(view);
  }, []);
  const closeView = useCallback(() => setOpenView(null), []);
  // A view is a list of its own: a selection does not carry into it or out of it.
  useEffect(() => { useSelection.getState().end(); }, [openView]);
  const savedViews = useViewStore((s) => s.views);
  // Hide view mail: the engine leaves the picked views' mail out of the folder lists. Told when the
  // pick changes, and again after each sync (new mail may sit in a view).
  const [hideOpen, setHideOpen] = useState(false);
  const hidePrefs = useMobileStore((s) => s.prefs);
  const hiddenIds = hiddenViewIds(hidePrefs, savedViews);
  const hiddenKey = hiddenIds ? hiddenIds.join('\n') : '';
  const syncedAt = Object.values(syncState || {}).reduce((n, v) => (v?.state === 'idle' && v.at > n ? v.at : n), 0);
  // The hidden mail per folder (`members`), so the badges leave it out as desktop's do.
  const [hiddenMembers, setHiddenMembers] = useState(null);
  useEffect(() => {
    const viewIds = hiddenKey ? hiddenKey.split('\n') : null;
    let live = true;
    const timer = setTimeout(() => {
      daemonCall('mobile.views.setHidden', { viewIds })
        .then((reply) => { if (live) setHiddenMembers(viewIds && reply?.members ? reply.members : null); })
        .catch(() => {});
    }, viewIds ? 400 : 0);
    return () => { live = false; clearTimeout(timer); };
  }, [hiddenKey, syncedAt]);
  const shownFolders = useMemo(() => foldersLessHidden(folders, activeAccountId, hiddenMembers), [folders, activeAccountId, hiddenMembers]);
  const shownUnread = useMemo(() => unreadLessHidden(unread, hiddenMembers), [unread, hiddenMembers]);
  // Privacy mode (privacy.jsx): the names it masks in free text, read while it is on, again as
  // accounts change and after each sync (new correspondents).
  const privacyOn = usePrivacyOn();
  useEffect(() => {
    if (privacyOn) loadPrivacyNames();
  }, [privacyOn, accounts, syncedAt]);
  const folderTabs = useMobileStore((s) => s.prefs.sidebarFolders) === 'tabs';
  // Focus (FocusSession.jsx): the engine's session read at launch, the start sheet from the drawer.
  const [focusOpen, setFocusOpen] = useState(false);
  const closeFocus = useCallback(() => setFocusOpen(false), []);
  useBackLayer(focusOpen, closeFocus);
  const onFocus = useCallback(() => { setPanel(null); setFocusOpen(true); }, []);
  useEffect(() => { useFocus.getState().load(); }, []);
  const onHideViews = useCallback(() => {
    setPanel(null);
    setHideOpen(true);
  }, []);
  const onSaveHide = useCallback((patch) => useMobileStore.getState().setPrefs(patch), []);
  // Each account's custom fields, once (fields.js): the viewer's strip only reads them.
  const fieldAccounts = useMobileStore((s) => s.accounts);
  useEffect(() => { for (const a of fieldAccounts) requestFields(a.id); }, [fieldAccounts]);
  const viewCounts = useViewStore((s) => s.counts);
  const viewUnread = useViewStore((s) => s.unread);
  // A reminder opens its Sent copy the way a notification tap opens a message.
  const onOpenFollowUp = useCallback((f) => {
    useMobileStore.getState().followUpSeen(f.id);
    setFollowUpsOpen(false);
    setTap({ accountId: f.accountId, folder: f.folder, uid: f.uid });
  }, []);
  // A draft reopens from its own account (in All Inboxes the list holds every account's).
  const onOpenDraft = useCallback((id) => {
    const s = useMobileStore.getState();
    const accountId = s.drafts.find((d) => d.id === id)?.accountId ?? s.activeAccountId;
    if (accountId) setCompose({ key: Date.now(), accountId, mode: 'new', draftId: id });
  }, []);
  /// Where Settings opens: its first screen, or (the drawer's Views Edit and New) Settings > Views.
  const [settingsAt, setSettingsAt] = useState({ page: 'root', newView: false });
  const onSettings = useCallback(() => {
    setPanel(null);
    setSettingsAt({ page: 'root', newView: false });
    setSettingsOpen(true);
  }, []);
  const onEditViews = useCallback(() => {
    setPanel(null);
    setSettingsAt({ page: 'views', newView: false });
    setSettingsOpen(true);
  }, []);
  const onNewView = useCallback(() => {
    setPanel(null);
    setSettingsAt({ page: 'views', newView: true });
    setSettingsOpen(true);
  }, []);
  const closeSettings = useCallback(() => setSettingsOpen(false), []);
  // The issues sheet's Update password: Settings > Accounts > that account's Mail Server.
  const onUpdatePassword = useCallback((accountId) => {
    setPanel(null);
    setSettingsAt({ page: 'accounts', section: 'connection', account: accountId, newView: false });
    setSettingsOpen(true);
  }, []);
  // Settings > Accounts' Add account: the phone's own sign-in flow, in place of Settings.
  const onSettingsAddAccount = useCallback(() => {
    setSettingsOpen(false);
    setPanel('add');
  }, []);
  const closeSearch = useCallback(() => setSearchOpen(false), []);
  const openSearch = useCallback(() => setSearchOpen(true), []);
  // A search result is opened from its own account and folder, which need not be the open list's.
  const onOpenResult = useCallback((row) => {
    const { accountId, folder } = row;
    show(row, undefined, { accountId, folder });
  }, [show]);
  // An undone send comes back as a draft: compose opens it.
  const reopenDraft = useMobileStore((s) => s.reopenDraft);
  useEffect(() => {
    if (!reopenDraft) return;
    useMobileStore.getState().clearReopenDraft();
    setCompose({ key: Date.now(), accountId: reopenDraft.accountId, mode: 'new', draftId: reopenDraft.draftId });
  }, [reopenDraft]);
  useBackLayer(searchOpen, closeSearch, '.mv-search');
  useBackLayer(draftsOpen, closeDrafts, '.mv-drafts');
  useBackLayer(followUpsOpen, closeFollowUps, '.mv-drafts');
  useBackLayer(Boolean(openView), closeView, '.mv-view');
  useBackLayer(settingsOpen, closeSettings, SETTINGS_LAYER);
  const paywall = useMobileStore((s) => s.paywall);
  useEffect(() => {
    if (DEMO_PREMIUM) useMobileStore.getState().openPaywall();
  }, []);
  const closePaywall = useCallback(() => useMobileStore.getState().closePaywall(), []);
  useBackLayer(Boolean(paywall), closePaywall, '.mv-premium');
  const onSelectFolder = useCallback((path) => {
    setPanel(null);
    setOpenView(null);
    useMobileStore.getState().selectFolder(path);
  }, []);
  // A folder of an account's section in All Inboxes' drawer: that account's folder.
  const onSelectFolderIn = useCallback((accountId, path) => {
    setPanel(null);
    setOpenView(null);
    useMobileStore.getState().openAt(accountId, path);
  }, []);
  const onAllInboxes = useCallback(() => {
    setPanel(null);
    setOpenView(null);
    useMobileStore.getState().selectAllInboxes();
  }, []);
  // Desktop's group row: the group's inbox (All Inboxes of its accounts).
  const inboxGroup = useMobileStore((s) => s.inboxGroup);
  const onOpenGroup = useCallback((name) => {
    setPanel(null);
    setOpenView(null);
    useMobileStore.getState().selectGroup(name);
  }, []);
  // All Inboxes marks each row with its account (desktop's account dot).
  const allInboxes = activeFolder === ALL_INBOXES;
  // What the switcher checks: desktop's rule (utils/sidebarSelection.js), as the drawer marks it and
  // desktop's account chooser does (an open view checks no account).
  const switcherMark = sidebarSelection({ unified: allInboxes, group: inboxGroup, accountId: activeAccountId, viewId: openView?.id ?? null });
  // Desktop's keyboard shortcuts (an iPad keyboard, shortcuts.js): the app's own here, the
  // reader's handed to the open Viewer.
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const shortcutRef = useRef(null);
  shortcutRef.current = (action) => {
    const s = useMobileStore.getState();
    const special = (use) => (s.folders || []).find((f) => String(f.specialUse || '').toLowerCase() === use)?.path;
    if (READER_SHORTCUTS.includes(action)) {
      if (open) window.dispatchEvent(new CustomEvent('mv-shortcut', { detail: { action } }));
      return;
    }
    switch (action) {
      case 'compose': onNewMessage(); break;
      case 'focusSearch': setSearchOpen(true); break;
      case 'showShortcuts': setShortcutsOpen((v) => !v); break;
      case 'openSettings': onSettings(); break;
      case 'escape': popTopLayer(); break;
      case 'nextEmail': stepOpen('next'); break;
      case 'prevEmail': stepOpen('prev'); break;
      case 'goToInbox': if (!allInboxes) onSelectFolder('INBOX'); break;
      case 'goToSent': { const p = special('\\sent'); if (p && !allInboxes) onSelectFolder(p); break; }
      case 'goToDrafts': { const p = special('\\drafts'); if (p && !allInboxes) onSelectFolder(p); break; }
      default: break;
    }
  };
  useShortcuts(useCallback((action) => shortcutRef.current?.(action), []));
  // Mail view chat (`viewStyle`): the folder by person (ChatView.jsx). All Inboxes stays a list.
  const chatView = useMobileStore((s) => s.prefs.viewStyle) === 'chat' && !allInboxes;
  const listThreads = useMobileStore((s) => s.prefs.threadMode) !== 'flat';
  // Desktop's Explorer (`emailListView`): the folder as a tree (Explorer.jsx). Not in chat or All Inboxes.
  const explorerOn = useMobileStore((s) => s.prefs.emailListView) === 'explorer';
  const explorer = explorerOn && !chatView && !allInboxes;
  // The account's Drafts folder is open: its local drafts are listed on top (read fresh on entry).
  const inDraftsFolder = !allInboxes && activeFolder != null && draftsFolder(folders)?.path === activeFolder;
  useEffect(() => { if (inDraftsFolder) useMobileStore.getState().loadDrafts(); }, [inDraftsFolder, activeAccountId]);
  const folderDrafts = useMemo(
    () => (inDraftsFolder ? drafts.filter((d) => d.accountId === activeAccountId) : []),
    [inDraftsFolder, drafts, activeAccountId],
  );
  const accountOf = useMemo(() => {
    if (!allInboxes) return null;
    const byId = new Map(accounts.map((a) => [a.id, a]));
    return (row) => byId.get(row.accountId);
  }, [allInboxes, accounts]);
  const onSelectAccount = useCallback((id) => {
    setPanel(null);
    setOpenView(null);
    useMobileStore.getState().selectAccount(id);
  }, []);
  // Desktop's mail arrival: after the tour's Get started, and after an account added outside the
  // tour (inside it, the tour's own end shows it).
  const [arrival, setArrival] = useState(null); // null | 'onboarding' | 'account'
  const inTour = useRef(false);
  const arrived = useCallback(() => { if (!inTour.current) setArrival('account'); }, []);
  const onAdd = useCallback(async (form) => {
    const result = await useMobileStore.getState().addAccount(form);
    if (result.ok) {
      setPanel(null);
      arrived();
    }
    return result;
  }, [arrived]);
  const onImport = useCallback((request) => useMobileStore.getState().importFromDesktop(request), []);
  // The import's Done: open the first imported account and close the panel; nothing imported
  // leaves the picker up.
  const onImported = useCallback(async ({ imported }) => {
    if (!imported?.length) return;
    setPanel(null);
    await useMobileStore.getState().openImported(imported);
    arrived();
  }, [arrived]);
  const onOAuth = useCallback(async (provider) => {
    if (DEMO_SIGNIN === 'close') {
      setTimeout(() => {
        logLine({ signinDemo: 'close' });
        closeAuthSheet().catch((err) => logLine({ signinDemo: 'closeFailed', error: errorOf(err) }));
      }, 20000);
    }
    const result = await useMobileStore.getState().signIn(provider);
    if (DEMO_SIGNIN) logLine({ signinDemo: 'finished', ok: result.ok, code: result.code ?? null });
    if (result.ok) {
      setPanel(null);
      arrived();
    }
    return result;
  }, [arrived]);
  // Both "Sign in again" controls run the store's one reauth, whose busy and error state the
  // banner shows; the switcher opens that account first, so its banner is the one on screen.
  const reauthState = useMobileStore((s) => s.reauthState);
  const onSwitcherReauth = useCallback(async (id) => {
    setPanel(null);
    const store = useMobileStore.getState();
    if (store.reauthState?.busy) return;
    if (store.activeAccountId !== id) await store.selectAccount(id);
    await store.reauth(id);
  }, []);
  const onOAuthCancel = useCallback(() => useMobileStore.getState().cancelSignIn(), []);
  const onSwitchToImap = useCallback((id) => useMobileStore.getState().switchToImap(id), []);
  useEffect(() => {
    if (DEMO_SIGNIN && status === 'ready') setPanel('add');
  }, [status]);

  // The first-run tour (onboarding/): decided once, when the accounts are known. A fresh install
  // (never finished, no accounts) shows it before anything else; one with accounts is marked done
  // without seeing it. Held in state from then on: adding an account in the tour makes the store
  // 'ready' mid-way, and the tour must stay up. Settings' Replay tour opens it again.
  const [tour, setTour] = useState(null); // null | { steps }
  // New mail notifications: once an account is here and the tour is not on the screen, the system
  // is asked one time and a yes turns them on (notifyAsk.js), as Apple Mail starts.
  const [tourChecked, setTourChecked] = useState(NO_TOUR);
  const hasAccount = accounts.length > 0;
  useEffect(() => {
    if (hasAccount && tourChecked && !tour && !PERF_BUILD) askNotificationsOnce();
  }, [hasAccount, tourChecked, tour]);
  useEffect(() => {
    if (tourChecked || (status !== 'noAccount' && status !== 'ready')) return undefined;
    let live = true;
    const accountCount = useMobileStore.getState().accounts.length;
    daemonCall('mobile.settings.get').then(
      (settings) => {
        if (!live) return;
        const gate = onboardingGate(settings, accountCount);
        if (gate === 'show') setTour({ steps: mobileOnboardingSteps(0) });
        if (gate === 'markComplete') daemonCall('mobile.settings.set', { onboardingComplete: true }).catch(() => {});
        setTourChecked(true);
      },
      () => { if (live) setTourChecked(true); },
    );
    return () => { live = false; };
  }, [status, tourChecked]);
  const onReplayTour = useCallback(() => {
    setSettingsOpen(false);
    setPanel(null);
    setTour({ steps: mobileOnboardingSteps(useMobileStore.getState().accounts.length) });
  }, []);
  inTour.current = Boolean(tour);
  // `done`: Get started (not Skip tour) shows the arrival.
  const closeTour = useCallback((done) => {
    setTour(null);
    if (done === true) setArrival('onboarding');
  }, []);
  const arrivalLayer = arrival && <MailArrival kind={arrival} onClose={() => setArrival(null)} />;

  if (tour) {
    return (
      <div className="mv-kb-layer mv-app">
        <Onboarding steps={tour.steps} onAdd={onAdd} onOAuth={onOAuth} onOAuthCancel={onOAuthCancel} onFinish={closeTour} />
        <Toasts />
      </div>
    );
  }

  // Until the tour check answers, a fresh install shows loading: an add-account screen here would
  // be swapped for the tour a moment later, unmounting a sign-in or import already under way.
  if (status === 'loading' || status === 'failed' || (status === 'noAccount' && !tourChecked)) {
    return (
      <div className="mv-kb-layer mv-app">
        {status !== 'failed' ? (
          <p className="mv-status">{t('explorer.loading')}</p>
        ) : (
          <div className="mv-status">
            <p>{t('mobile.list.loadFailed')}</p>
            <Button variant="secondary" size="touch" className="mt-3" onClick={start}>{t('common.retry')}</Button>
          </div>
        )}
      </div>
    );
  }

  if (status === 'noAccount') {
    return (
      <KeyboardLayer className="mv-app" scroll=".mv-add">
        <AddAccount onSubmit={onAdd} onOAuth={onOAuth} onOAuthCancel={onOAuthCancel} onImport={onImport} onImported={onImported} autoStart={DEMO_SIGNIN ? 'google' : null} />
      </KeyboardLayer>
    );
  }

  const account = accounts.find((a) => a.id === activeAccountId);
  const folder = folders.find((f) => f.path === activeFolder) || { path: activeFolder || 'INBOX', name: activeFolder };
  const listKey = `${activeAccountId}/${activeFolder}`;

  let askTitle = t('mobile.confirmDelete.title');
  if (askDelete?.count > 1) {
    askTitle = askDelete.kind === 'move'
      ? t('mobile.confirmConversation.move', { count: askDelete.count })
      : t('mobile.confirmConversation.delete', { count: askDelete.count });
  }
  // The compose button is on the screen while no message is open (always beside a docked one);
  // the toasts sit beside it then.
  const fabShown = (split || !open) && !selecting;
  const activeRow = split && open ? { accountId: open.accountId, uid: open.row.uid } : null;
  return (
    <div className={split ? `mv-kb-layer mv-app mv-app--split${pane === 'below' ? ' mv-app--below' : ''}` : 'mv-kb-layer mv-app'}>
      {selecting ? <SelectionHeader /> : (
        <ListHeader
          title={allInboxes ? (inboxGroup || t('sidebar.allInboxes')) : folderLabel(folder)}
          count={listState === 'ready' ? total : null}
          sub={(
            <>
              {account && (
                <AccountButton account={account} allInboxes={allInboxes} shownAccounts={shownAccounts} onOpen={() => setPanel('switcher')} />
              )}
              <StatusLine sync={sync} pending={pending} accountCount={allInboxes ? shownAccounts.length : 1} onRetry={onRefresh} />
            </>
          )}
          tools={!chatView && !allInboxes && (
            <Button variant="ghost" size="touch" icon data-mv-explorer-switch aria-pressed={explorer}
              aria-label={t('explorer.name')} onClick={() => useMobileStore.getState().setPrefs({ emailListView: explorer ? 'list' : 'explorer' })}>
              <Network size={22} aria-hidden="true" />
            </Button>
          )}
          onMenu={openDrawer}
          onSelect={listState === 'ready' && !chatView && !explorer ? beginSelect : null}
          onSearch={openSearch}
        />
      )}
      <IssuesHost accounts={shownAccounts} onUpdatePassword={onUpdatePassword} />
      <GraphImapBanner accounts={shownAccounts} onSwitch={onSwitchToImap} />
      {tourChecked && !arrival && <TourPrompts onTour={onReplayTour} />}
      {arrivalLayer}
      {shortcutsOpen && <ShortcutsSheet onClose={() => setShortcutsOpen(false)} />}
      {hideOpen && <HideViewMailSheet views={savedViews} prefs={hidePrefs} onSave={onSaveHide} onClose={() => setHideOpen(false)} />}
      {/* Desktop's Tabs folder mode: the account's chips above its list. */}
      {folderTabs && !allInboxes && !searchOpen && folders.length > 0 && (
        <FolderTabs folders={shownFolders} accountId={activeAccountId} activeFolder={activeFolder} onSelect={onSelectFolder} onAll={openDrawer} />
      )}
      <OutboxRow initialOpen={DEMO_OUTBOX} />
      {/* Desktop's Premium notes, pinned where desktop pins them: an inbox or All Inboxes. */}
      {(allInboxes || activeFolder === 'INBOX') && !searchOpen && <LifecycleNotes />}
      {folderDrafts.length > 0 && (
        <DraftRows
          drafts={folderDrafts}
          onOpen={onOpenDraft}
          className="mv-drafts__list mv-drafts__list--inline"
          aria-label={t('mobile.drafts.title')}
          data-mv-local-drafts
        />
      )}
      {listState === 'ready' && list && chatView && (
        <ChatView key={listKey} accountId={activeAccountId} folder={activeFolder} list={list} onOpen={onOpen} onSwipe={onSwipe} emptyNote={folderDrafts.length === 0} wheel={listWheel} />
      )}
      {listState === 'ready' && list && explorer && (
        <Explorer key={listKey} accountId={activeAccountId} folder={activeFolder} list={list} onOpen={onOpen} onSwipe={onSwipe} wheel={listWheel} />
      )}
      {listState === 'ready' && list && !chatView && !explorer && (
        <MessageList
          key={listKey}
          cache={list}
          onOpen={onOpen}
          onSwipe={onSwipe}
          wheel={rowWheel}
          accountOf={accountOf}
          onRefresh={onRefresh}
          refreshing={Boolean(pulled) && sync?.state !== 'syncing'}
          demoSwipe={DEMO_SWIPE}
          emptyNote={folderDrafts.length === 0}
          active={activeRow}
          scrubber={allInboxes ? null : { accountId: activeAccountId, folder: activeFolder, threads: listThreads }}
        />
      )}
      {listState === 'loading' && <p className="mv-status">{t('explorer.loading')}</p>}
      {listState === 'failed' && (
        <div className="mv-status">
          <p>{t('mobile.list.loadFailed')}</p>
          <Button variant="secondary" size="touch" className="mt-3" onClick={loadList}>{t('common.retry')}</Button>
        </div>
      )}
      <EdgeZone onOpenDrawer={pullDrawer} onCloseDrawer={closePanel} />
      {fabShown && (
        <button type="button" className="mv-fab" data-mv-compose aria-label={t('mobile.compose.new')} onClick={onNewMessage}>
          <ComposeIcon />
        </button>
      )}
      {panel === 'drawer' && (
        <FolderDrawer
          account={account}
          accounts={shownAccounts}
          unread={shownUnread}
          inboxGroup={inboxGroup}
          onOpenGroup={onOpenGroup}
          onAllInboxes={onAllInboxes}
          folders={shownFolders}
          activeFolder={activeFolder}
          onSelect={onSelectFolder}
          onSelectIn={onSelectFolderIn}
          onSelectAccount={onSelectAccount}
          onClose={closePanel}
          still={drawerStill}
          onAddAccount={() => setPanel('add')}
          onReauth={onSwitcherReauth}
          reauthBusy={Boolean(reauthState?.busy)}
          drafts={drafts.length}
          onDrafts={onDrafts}
          followUps={followUps.length}
          followUpsDue={followUps.filter((f) => f.state === 'due').length}
          onFollowUps={onFollowUps}
          onSettings={onSettings}
          views={savedViews}
          viewCounts={viewCounts}
          viewUnread={viewUnread}
          onView={onView}
          activeView={openView?.id ?? null}
          onEditViews={onEditViews}
          onHideViews={onHideViews}
          hidingViews={Boolean(hiddenIds)}
          onNewView={onNewView}
          onFocus={onFocus}
          onNotes={onNotes}
          onInsights={onInsights}
          onContacts={onContacts}
        />
      )}
      {panel === 'switcher' && (
        <AccountSwitcher
          accounts={shownAccounts}
          activeAccountId={switcherMark.accountId}
          unread={shownUnread}
          onSelect={onSelectAccount}
          onAdd={() => setPanel('add')}
          allInboxes={shownAccounts.length >= 2 && !allInboxesHidden ? { unread: shownAccounts.reduce((n, a) => n + (shownUnread[a.id] || 0), 0) } : null}
          allInboxesActive={switcherMark.allInboxes}
          onAllInboxes={onAllInboxes}
          onOpenGroup={onOpenGroup}
          activeGroup={switcherMark.group}
          onReauth={onSwitcherReauth}
          reauthBusy={Boolean(reauthState?.busy)}
          onClose={closePanel}
        />
      )}
      {panel === 'add' && (
        <KeyboardLayer className="mv-add-overlay" scroll=".mv-add">
          <AddAccount onSubmit={onAdd} onOAuth={onOAuth} onOAuthCancel={onOAuthCancel} onCancel={closePanel} onImport={onImport} onImported={onImported} autoStart={DEMO_SIGNIN ? 'google' : null} />
        </KeyboardLayer>
      )}
      {thread && (
        <ThreadView
          // Its own key space: the viewer's key names the same message when the head is opened, and
          // two siblings with one key left a stranded conversation that Back could not close.
          key={`thread:${thread.accountId}/${thread.folder}/${thread.row.uid}`}
          accountId={thread.accountId}
          folder={thread.folder}
          row={thread.row}
          list={list}
          accountOf={accountOf}
          onOpen={onOpenMember}
          onSwipe={onSwipe}
          onClose={closeThread}
          wheel={listWheel}
        />
      )}
      {notesOpen && <NotesBoard onOpen={onOpenNote} onClose={closeNotes} />}
      {insightsOpen && <Insights onOpen={onOpenInsight} onClose={closeInsights} />}
      {contactsOpen && <Contacts onEmail={onEmailContact} onClose={closeContacts} />}
      {open && (
        <Viewer
          key={`viewer:${open.accountId}/${open.folder}/${open.row.uid}`}
          accountId={open.accountId}
          folder={open.folder}
          row={open.row}
          folders={open.accountId === activeAccountId ? folders : (otherFolders?.accountId === open.accountId ? otherFolders.folders : [])}
          onClose={onClose}
          onAction={onViewerAction}
          onMove={onViewerMove}
          onDelete={onViewerDelete}
          onCompose={onViewerCompose}
          onStep={stepOpen}
          initialPicking={DEMO_MOVE}
          docked={split}
          below={pane === 'below'}
        />
      )}
      {split && !open && (
        <div className={`mv-reader-empty${pane === 'below' ? ' mv-reader-empty--below' : ''}`} data-mv-reader-empty>
          <p>{t('viewer.selectEmailRead')}</p>
        </div>
      )}
      <KeepDock onOpen={setTap} />
      {moving && (
        <MovePicker accountId={moving.accountId} folders={moving.folders || []} current={moving.folder} onPick={onSwipeMove} onClose={closeMoving} />
      )}
      {askDelete && (
        <Sheet kind="sheet" label={askTitle} onClose={() => setAskDelete(null)}>
          <div className="mv-sheet__grip" aria-hidden="true" />
          <h2 className="mv-sheet__title">{askTitle}</h2>
          <div className="mv-acct__actions" data-mv-confirm-delete>
            <Button variant="secondary" size="touch" data-mv-confirm-cancel onClick={() => setAskDelete(null)}>{t('common.cancel')}</Button>
            <Button
              variant={askDelete.kind === 'move' ? 'primary' : 'danger'}
              size="touch"
              data-mv-confirm-run
              onClick={() => { const { run } = askDelete; setAskDelete(null); run(); }}
            >
              {askDelete.kind === 'move' ? t('mobile.actions.move') : t('common.delete')}
            </Button>
          </div>
        </Sheet>
      )}
      {/* A view wears the list's header (ListHeader.jsx): its menu opens the drawer over it, its
          Search opens over it (drawn after it, at the same height). */}
      {openView && <ViewResults view={openView} onOpen={onOpenResult} onSwipe={onSwipe} onMenu={openDrawer} onSearch={openSearch} wheel={listWheel} />}
      {searchOpen && <Search onOpen={onOpenResult} onSwipe={onSwipe} onClose={closeSearch} initialQuery={DEMO_SEARCH_QUERY} wheel={listWheel} />}
      {draftsOpen && <DraftsList onOpen={onOpenDraft} onClose={closeDrafts} />}
      {followUpsOpen && <FollowUpList onOpen={onOpenFollowUp} onClose={closeFollowUps} />}
      {settingsOpen && <Settings onClose={closeSettings} onReplayTour={onReplayTour} onAddAccount={onSettingsAddAccount} onBugEmail={onBugEmail} page={(DEMO_SETTINGS && QUERY.get('page')) || settingsAt.page} section={DEMO_SETTINGS ? QUERY.get('section') : (settingsAt.section || null)} account={settingsAt.account || null} newView={settingsAt.newView} />}
      {paywall && <Premium feature={paywall.feature} onClose={closePaywall} />}
      {compose && (
        <Compose
          key={compose.key}
          accountId={compose.accountId}
          fromEmail={accounts.find((a) => a.id === compose.accountId)?.email || ''}
          mode={compose.mode}
          original={compose.original || null}
          draftId={compose.draftId || null}
          starter={compose.starter || ''}
          prefill={compose.prefill || null}
          onClose={closeCompose}
        />
      )}
      {selecting && <SelectionBar confirm={confirmBulk} />}
      <Toasts lifted={selecting} besideFab={fabShown} />
      {focusOpen && <FocusSheet onClose={closeFocus} />}
      {/* Desktop's Focus lock covers everything, last in the tree. */}
      <FocusLock />
    </div>
  );
}

export default App;
