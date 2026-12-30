// The sample under a customization tip's option: one function from the
// option's `preview` kind (src/data/tips.js) to its sample. The folders, the
// reading pane, the conversations, the colours and the list's look draw a
// small app window (MiniWorkspace), the colours with their swatches beside it;
// the buttons, swipes, marking read and undo send that window with the option
// playing in it, and the notifications and backups a small scene
// (TipScenes.jsx). All of them are filled with the person's own accounts,
// folders and newest messages, masked as the list masks them. The app icons
// are the icon pictures Settings offers.
import React, { useEffect, useMemo } from 'react';
import { t, useT } from '../../i18n/index.js';
import { useMailStore } from '../../stores/mailStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { getAccountColor, getAccountInitial } from '../../utils/accountAvatar';
import { getRowParties } from '../../utils/emailParser';
import { displayText } from '../../utils/bidiText';
import { cleanPreviewText } from '../../utils/previewText';
import { isOutgoingMailboxName } from '../../utils/sentFolder';
import { castRows } from '../../hooks/useQuickActionSamples';
import { APP_ICONS } from '../../utils/appIconImages';
import { PALETTE_TOKENS } from '../../utils/paletteTokens';
import { applyCustomPalette, customTokens } from '../../utils/customPalette';
import { useThemeStore } from '../../stores/themeStore';
import { SAMPLE_SIDEBAR_DATA } from '../settings/views/PreviewViews';
import { PartyNames } from '../EmailRow';
import { Private } from '../privacy/Private';
import { MiniWorkspace } from './MiniWorkspace';
import { ActionsPlayground, BackupSample, ButtonColoursSample, MarkReadSample, NotificationSample, SoundPlay, SwipeSample, UndoSendSample } from './TipScenes';
import { CustomPaletteEditor } from '../settings/views/CustomPaletteEditor';
import { GroupRowsPreview } from './GroupsSample';
import { useAccountImages } from '../../hooks/useAccountImages';
import { firstLetter } from '../../utils/firstLetter';

// System folders by their special use, as the samples name and draw them.
const ROLES = { '\\Sent': ['sent', 'list.sent'], '\\Drafts': ['drafts', 'sidebar.drafts'], '\\Archive': ['archive', 'common.archive'] };
const isInbox = (box) => String(box?.path ?? '').toLowerCase() === 'inbox' || box?.specialUse === '\\Inbox';
// A server that names no special use still names its folders: Sent as the list reads it, Archive by its name.
const ARCHIVE_NAME_RE = /^(archive|archives|archiv|archivo|archivio|archief|arkiv|archiwum)$/i;
const leaf = (box) => String(box?.name || box?.path || '').split(/[/.]/).pop().trim();
const isSent = (box) => box?.specialUse === '\\Sent' || isOutgoingMailboxName(box?.path) || isOutgoingMailboxName(box?.name);
const isArchive = (box) => box?.specialUse === '\\Archive' || ARCHIVE_NAME_RE.test(leaf(box));
// The app window samples' folders (MiniWorkspace): the open account's Inbox, Sent and Archive, in
// that order, wherever they sit in a long folder list.
const WINDOW_FOLDERS = [['inbox', 'sidebar.inbox', isInbox], ['sent', 'list.sent', isSent], ['archive', 'common.archive', isArchive]];
// The newest messages the samples draw: the app window samples three, the list's and the buttons' five.
const NEWEST = 5;
// Tip 11's list beside the open email: the share of the window the app's list has.
const LIST_WIDTH = '62%';
// Tip 11 draws text under its rows: it looks this far down the list for the messages with the most
// text, and takes one with at least this much (about three lines of a sample row) before a shorter one.
const WORDY_WALK = 200;
const WORDY_CHARS = 160;
const textOf = (email) => {
  const a = cleanPreviewText(email?.previewText) || '';
  const b = cleanPreviewText(email?.snippet) || '';
  return a.length >= b.length ? a : b;
};

/**
 * Tip 11's rows: the five messages with the most text among the list's newest, in list order, each
 * a sample copy whose preview text is its longest (the preview or the snippet). Never text a
 * message does not have: one with a short snippet shows that, one with none shows none.
 */
function wordiest(rows) {
  const walked = rows.slice(0, WORDY_WALK).map((email, index) => ({ email, index, text: textOf(email) }));
  const rich = walked.filter((row) => row.text.length >= WORDY_CHARS);
  const rest = walked.filter((row) => row.text.length < WORDY_CHARS).sort((a, b) => b.text.length - a.text.length || a.index - b.index);
  return [...rich.slice(0, NEWEST), ...rest].slice(0, NEWEST).sort((a, b) => a.index - b.index)
    .map(({ email, text }) => (text && text !== email.previewText ? { ...email, previewText: text } : email));
}

/**
 * The person's own mail for the samples: their accounts (names and colours),
 * the open account's folders (`windowFolders`: its Inbox, Sent and Archive),
 * the inbox's newest messages (`messages`, the three newest masked like the
 * list in privacy mode; `emails`, the five newest rows themselves, for the
 * samples drawn by the list's own row). A part with nothing in it yet keeps the
 * sample, so a sample is never empty.
 */
export function useOwnPreviewData() {
  const accounts = useMailStore((s) => s.accounts);
  const mailboxes = useMailStore((s) => s.mailboxes);
  const sortedEmails = useMailStore((s) => s.sortedEmails);
  const accountColors = useSettingsStore((s) => s.accountColors);
  const displayNames = useSettingsStore((s) => s.displayNames);
  const hiddenAccounts = useSettingsStore((s) => s.hiddenAccounts);
  const accountImages = useAccountImages(accounts);
  return useMemo(() => {
    const ordered = useSettingsStore.getState().getOrderedAccounts?.(accounts || []) || accounts || [];
    const own = ordered.filter((account) => !hiddenAccounts?.[account.id]).slice(0, 4).map((account) => {
      const name = displayNames?.[account.id] || account.name || account.email || '';
      return {
        id: account.id,
        name: <Private kind="name">{name}</Private>,
        initial: firstLetter(getAccountInitial(account, displayNames?.[account.id])),
        color: getAccountColor(accountColors || {}, account),
        image: accountImages[account.id] || null,
      };
    });
    const boxes = (mailboxes || []).filter((box) => box && !(box.flags || []).includes('\\Noselect'));
    const folders = [
      ...boxes.filter(isInbox).slice(0, 1).map(() => ({ id: 'inbox', key: 'sidebar.inbox' })),
      ...boxes.filter((box) => !isInbox(box)).map((box) => {
        const role = ROLES[box.specialUse];
        return role ? { id: role[0], key: role[1] } : { id: box.path, name: box.name || box.path };
      }),
    ].slice(0, 6);
    const windowFolders = WINDOW_FOLDERS.filter(([, , is]) => boxes.some(is)).map(([id, key]) => ({ id, key }));
    // The list is newest first already: its first rows are the newest.
    const emails = (sortedEmails || []).filter(Boolean).slice(0, NEWEST);
    const messages = emails.slice(0, 3).map((email, index) => {
      const snippet = cleanPreviewText(email.previewText || email.snippet);
      const date = email.date ? new Date(email.date) : null;
      return {
        id: `${index}-${email.uid}`,
        sender: React.createElement(PartyNames, { parties: getRowParties(email) }),
        subject: React.createElement(Private, { kind: 'text' }, displayText(email.subject, t('common.noSubject'))),
        snippet: snippet ? React.createElement(Private, { kind: 'text' }, snippet) : undefined,
        date: date && !Number.isNaN(date.getTime()) ? date : undefined,
        unread: !email.flags?.includes('\\Seen'),
      };
    });
    const sample = emails.length ? emails : castRows(own[0]?.id || 'sample').slice(0, NEWEST);
    return {
      wordy: emails.length ? wordiest((sortedEmails || []).filter(Boolean)) : sample,
      accounts: own.length ? own : SAMPLE_SIDEBAR_DATA.accounts,
      folders: folders.length ? folders : SAMPLE_SIDEBAR_DATA.folders,
      windowFolders,
      messages: messages.length ? messages : SAMPLE_SIDEBAR_DATA.messages,
      emails: sample,
    };
  }, [accounts, mailboxes, sortedEmails, accountColors, displayNames, hiddenAccounts, accountImages]);
}

// A colour set's swatches, by the names Settings gives them where it has one (the Custom editor's).
const SWATCHES = [['accent', 'settings.colors.seedAccent'], ['bg', 'settings.colors.seedBg'],
  ['surface', 'tips.t5.swatchSurface'], ['text', 'settings.colors.seedText']];

/**
 * A colour set's own colours in a theme, each a swatch with its name: the palette's variables as the
 * stylesheet sets them (utils/paletteTokens.js, held to styles/palettes.css), Custom's from the
 * person's own colours as they are now.
 */
function PaletteSwatches({ theme, palette }) {
  const t = useT();
  const custom = useThemeStore((s) => (palette === 'custom' ? s.customPalette : null));
  const mode = theme === 'light' ? 'light' : 'dark';
  const tokens = custom ? customTokens(custom, mode) : PALETTE_TOKENS[palette]?.[mode];
  if (!tokens) return null;
  return (
    <ul data-testid="palette-swatches" className="m-0 p-0 list-none flex-none w-[118px] flex flex-col gap-1.5 text-xs text-mail-text">
      {SWATCHES.map(([token, key]) => (
        <li key={token} data-testid="palette-swatch" data-token={token} data-hex={tokens[token]} className="flex items-center gap-2 min-w-0">
          <span aria-hidden="true" className="flex-none w-5 h-5 rounded-md border border-mail-border" style={{ background: tokens[token] }} />
          <span className="truncate">{t(key)}</span>
        </li>
      ))}
    </ul>
  );
}

/** A colour sample: the window in those colours, their swatches beside it. */
function Colored({ theme, palette, children }) {
  return (
    <div className="flex items-start gap-3">
      <div className="flex-1 min-w-0">{children}</div>
      <PaletteSwatches theme={theme} palette={palette} />
    </div>
  );
}

/**
 * "Your own" colours (tip 5): the window in the person's Custom colours, their swatches beside it,
 * and under them the colour editor Settings has, on the same store: an edit is drawn at once, here
 * and (it picks Custom) in the whole app. The editor's stylesheet is written when the card shows,
 * so the window has the colours before Custom is picked (it is scoped to Custom: nothing else moves).
 */
function CustomPaletteSample({ own, theme }) {
  const customPalette = useThemeStore((s) => s.customPalette);
  useEffect(() => { applyCustomPalette(useThemeStore.getState().customPalette); }, []);
  const edit = (mode, entry) => {
    const store = useThemeStore.getState();
    store.setCustomPalette(mode, entry);
    if (store.palette !== 'custom') store.setPalette('custom');
  };
  return (
    <div className="flex flex-col gap-3">
      <Colored theme={theme} palette="custom">
        <MiniWorkspace {...own} layout="below" listStyle="compact" theme={theme} palette="custom" small />
      </Colored>
      <div onClick={(event) => event.stopPropagation()}>
        <CustomPaletteEditor value={customPalette} mode={theme === 'light' ? 'light' : 'dark'} onChange={edit} />
      </div>
    </div>
  );
}

/**
 * The sample of `value` for a tip setting, as its `kind` draws it. `disabled`:
 * the option is off now and is drawn as it would look. `ctx`: useTipContext.
 * `hint`: the first sample of a tip with a "try it" card shows where to start.
 */
export function TipPreview({ kind, setting, value, disabled, data, ctx, hint = false }) {
  // The app window as the person has it; each kind swaps in its option. A list beside the reader
  // is too narrow for one line, so it draws two-line rows, as the real list does under 480px.
  const beside = ctx.layoutMode !== 'two-column';
  const own = {
    data, layout: beside ? 'beside' : 'below', listStyle: beside ? 'compact' : ctx.emailListStyle,
    density: ctx.listDensity, previewLines: ctx.listPreviewLines,
  };
  switch (kind) {
    case 'sidebar':
      // An option that cannot be picked now (Tree beside the switcher) is drawn as it would look.
      // The folders are what changes: the chip row for Tabs, the sidebar for the others.
      return <MiniWorkspace {...own} sidebarFolders={value} sidebarAccounts={disabled ? 'list' : ctx.accountsMode}
        focus={value === 'tabs' ? 'folders' : 'sidebar'} />;
    case 'pane':
      // Under the list the rows are one line each, as the stacked list draws them.
      return value === 'two-column'
        ? <MiniWorkspace {...own} layout="below" listStyle="default" focus="reader" />
        : <MiniWorkspace {...own} layout="beside" listStyle="compact" focus="reader" />;
    case 'thread':
      return <MiniWorkspace {...own} threadMode={value} focus="rows" />;
    case 'groupRows':
      // Lesson 22: the sidebar's own group rows in the look the option offers.
      return <GroupRowsPreview value={value} />;
    case 'theme':
      return <Colored theme={value} palette={ctx.palette}><MiniWorkspace {...own} theme={value} palette={ctx.palette} /></Colored>;
    case 'palette':
      // Beside its swatches the window is narrow: it stacks the reader under the list, as the app does.
      return (
        <Colored theme={ctx.theme} palette={value}>
          <MiniWorkspace {...own} layout="below" listStyle="compact" theme={ctx.theme} palette={value} small />
        </Colored>
      );
    case 'customPalette':
      return <CustomPaletteSample own={own} theme={ctx.theme} />;
    case 'buttonColours':
      return <ButtonColoursSample data={data} ctx={ctx} palette={value} />;
    case 'appIcon':
      return <img src={APP_ICONS[value]} width={64} height={64} alt="" className="block mx-auto mb-2" />;
    case 'quickActions':
      return <ActionsPlayground data={data} ctx={ctx} preset={value} hint={hint} />;
    case 'swipe':
      return <SwipeSample data={data} ctx={ctx} setting={setting} value={value} />;
    case 'markRead':
      return <MarkReadSample data={data} ctx={ctx} value={value} />;
    case 'undoSend':
      return <UndoSendSample data={data} ctx={ctx} value={value} />;
    case 'notification':
      return <NotificationSample data={data} value={value} />;
    case 'sound':
      return <SoundPlay value={value} />;
    case 'backup':
      return <BackupSample data={data} value={value} />;
    case 'list':
      // The list is the subject, with the five wordiest newest. It is as wide as the app's list beside
      // the open email, not the whole window: a message's preview text is at most 200 characters,
      // which fills three lines only at a list's width (the whole card wide it ran out in two).
      return <MiniWorkspace {...own} layout="beside" noSidebar listWidth={LIST_WIDTH} rows={NEWEST} emails={data.wordy} focus="list"
        listStyle={setting === 'emailListStyle' ? value : ctx.emailListStyle}
        density={(setting === 'listDensity' ? value : ctx.listDensity) === 'compact' ? 'compact' : 'comfortable'}
        previewLines={setting === 'listPreviewLines' ? value : ctx.listPreviewLines} />;
    default:
      return null;
  }
}
