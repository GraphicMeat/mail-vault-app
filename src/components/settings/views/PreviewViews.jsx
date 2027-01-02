// The small examples next to a preference (Settings > Appearance), as views: everything they show
// comes in as props or from the view context (viewContext.jsx). Desktop's PreferencePreview.jsx
// feeds them from its stores; the phone's containers from its prefs.
//
// Draw only illustrative content. These examples never put sample messages into the user's
// accounts or mail stores; the one real component they may show is an app's own list row, handed
// in drawn over sample messages (`listSample`), so the list sample cannot drift from the list.
import React from 'react';
import { ReviewMailSample } from '../../ui/primitives.js';
import { AlertCircle, Archive, ArrowLeft, CheckCircle2, ChevronDown, ChevronRight, Clock, Cloud, FileText, Folder, Inbox, Layers, MousePointer2, Network, Pin, Reply, Send, StickyNote, Timer, Users } from 'lucide-react';
import { listRowGround } from '../../../utils/listRowGround';
import { folderIconColor } from '../../../utils/folderIconColor';
import { AFTER_DELETE_SAMPLE, CONVERSATION_CONTACT, PREVIEW_ACCOUNTS, PREVIEW_ACCOUNT_LOOK, PREVIEW_FOLDERS, PREVIEW_MESSAGES, sampleConversation } from '../../../data/previewSamples.js';
import { useViewEnv, useT } from './viewContext';
import { GroupMark } from './GroupMark';
import '../../../styles/sidebar-layout-previews.css';
import '../../../styles/sidebar-navigation.css';
import '../../../styles/quick-actions.css';
import { AccountAvatar } from '../../ui/AccountAvatar';

export const SAMPLE_DATE = new Date(2026, 1, 25, 14, 30);
export const FIRST_REPLY = new Date(2026, 1, 25, 9, 15);

export function PreviewFrame({ label, children, note }) {
  const t = useT();
  return <figure className="preference-preview" aria-label={t('settings.preview.exampleOf', { setting: label })}>
    <figcaption>{note || t('settings.preview.example')}</figcaption>
    <div className="preference-preview-content">{children}</div>
  </figure>;
}

/**
 * Both unselected and selected color choices show their own real tokens. `data`: the message it
 * draws (`{ title, subject, second }`, nodes allowed: the daily tips hand in the person's own,
 * masked); the sample one without.
 */
export function ColorOptionPreview({ theme, palette, data = null }) {
  const t = useT();
  return <span className="color-option-preview" data-theme={theme} data-palette={palette} aria-hidden="true">
    <span className="color-preview-rail"><Inbox aria-hidden="true" size={14} /><Folder aria-hidden="true" size={14} /></span>
    <span className="color-preview-mail">
      <span className="color-preview-title">{data ? data.title : 'Nell Okafor'}</span>
      <span className="color-preview-subject">{data ? data.subject : t('settings.preview.subject')}</span>
      <span className="color-preview-second">{data ? data.second : 'Priya Raines'}</span>
    </span>
  </span>;
}

/** `effectiveTheme`: the theme a message shows in; `colors`: its `{ background, text }`. */
export function EmailThemePreviewView({ effectiveTheme, colors }) {
  const t = useT();
  const { formatTime } = useViewEnv();
  return <PreviewFrame label={t('settings.appearance.emailViewerTheme')}>
    <div className="preview-email-header"><strong>Nell Okafor</strong><span>{formatTime(SAMPLE_DATE)}</span></div>
    <div className="preview-email-body" data-email-theme={effectiveTheme} style={{ backgroundColor: colors.background, color: colors.text }}>
      <strong>{t('settings.preview.subject')}</strong>
      <p>{t('settings.preview.question')}</p>
    </div>
  </PreviewFrame>;
}

/** The two messages the samples draw when they are given none. */
const SAMPLE_MESSAGES = Object.freeze([
  { id: 'nell', sender: 'Nell Okafor', subjectKey: 'settings.preview.subject', date: SAMPLE_DATE },
  { id: 'priya', sender: 'Priya Raines', subjectKey: 'preview.row4.subject', date: FIRST_REPLY },
]);
const subjectOf = (t, message) => (message.subjectKey ? t(message.subjectKey) : message.subject);

// The list's row gutter in miniature (RowGutter in EmailRow.jsx): the same
// classes, so the sample stacks and aligns exactly as the real rows do.
// `messages`: up to two rows (`{ id?, sender, subject | subjectKey, snippet?, date?, read? }`,
// names and text may be nodes), the person's own in the daily tips; Nell and Priya without. A row
// with no text of its own shows the sample text under it; `read` draws it as read.
export function SampleRows({ singleLine = false, previewLines = 0, density, messages = null }) {
  const t = useT();
  const { formatTime } = useViewEnv();
  if (ReviewMailSample) {
    const rows = (messages || SAMPLE_MESSAGES).slice(0, 2).map(message => ({
      ...message, subject: subjectOf(t, message), snippet: message.snippet || t('listPreview.sample'),
      time: message.date ? formatTime(message.date) : '',
    }));
    return <ReviewMailSample messages={rows} singleLine={singleLine} density={density} previewLines={previewLines} />;
  }
  const stacked = !singleLine || previewLines > 0;
  return <div className={`preview-message-rows ${singleLine ? 'preview-single-line' : ''}`} data-list-density={density}>
    {(messages || SAMPLE_MESSAGES).slice(0, 2).map((message, index) => <div className="preview-message-row" key={message.id ?? index}
      data-read={message.read ? 'true' : undefined}>
      <span className={`row-gutter${stacked ? ' row-gutter-stacked' : ''}`} aria-hidden="true">
        <span className="row-gutter-cell">
          <span className="row-gutter-check"><span className="custom-checkbox preview-checkbox" /></span>
          <span className="row-gutter-slot"><Cloud size={13} className="text-mail-server" /></span>
        </span>
      </span>
      <span className="preview-message-copy"><strong>{message.sender}</strong><span>{subjectOf(t, message)}</span>
        {previewLines > 0 && <span className="preview-message-snippet" style={{ WebkitLineClamp: previewLines }}>{message.snippet || t('listPreview.sample')}</span>}
      </span>
      <span className="preview-time">{message.date ? formatTime(message.date) : null}</span>
    </div>)}
  </div>;
}

/**
 * The list beside or below the reading pane. `chatSample`: the sample conversation the chat view
 * shows (the app draws it). `messages`: SampleRows' rows; the first opens in the reader.
 */
export function PanePreview({ below = false, chat = false, chatSample = null, messages = null }) {
  const t = useT();
  if (chat) return chatSample;
  const open = messages?.[0];
  return <div className={`preview-mail-layout ${below ? 'preview-mail-below' : ''}`}>
    <div className="preview-mail-list"><span className="preview-pane-label">{t('workspace.messages')}</span><SampleRows singleLine={below} messages={messages} /></div>
    <div className="preview-mail-reader"><span className="preview-pane-label">{t('workspace.readingPane')}</span>
      <strong>{open ? subjectOf(t, open) : t('settings.preview.subject')}</strong>
      {open ? open.snippet && <p>{open.snippet}</p> : <p>{t('settings.preview.question')}</p>}
    </div>
  </div>;
}

/**
 * The message list sample in a row look (`singleLine`), `density` and `previewLines`, and under it
 * (hidden) its tallest state, three lines and comfortable, which holds the sample's height while
 * either changes. `listSample({ density, previewLines, singleLine })`: the app's own rows in place
 * of SampleRows; `messages`: SampleRows' rows.
 */
export function ListSample({ singleLine, density, previewLines = 0, listSample = null, messages = null }) {
  const rows = (rowDensity, lines) => (listSample
    ? listSample({ density: rowDensity, previewLines: lines, singleLine })
    : <SampleRows singleLine={singleLine} density={rowDensity} previewLines={lines} messages={messages} />);
  return <div className="preview-list-sample">
    {rows(density, previewLines)}
    <div className="preview-list-sample-tallest" aria-hidden="true">{rows('comfortable', 3)}</div>
  </div>;
}

/** The folders the folder icon choice draws, as the sidebar and the phone's drawer draw them. */
const FOLDER_SAMPLE = [
  [Inbox, 'sidebar.inbox', { path: 'INBOX' }],
  [Send, 'list.sent', { path: 'Sent', specialUse: '\\Sent' }],
  [FileText, 'sidebar.drafts', { path: 'Drafts', specialUse: '\\Drafts' }],
  [Archive, 'common.archiveFolder', { path: 'Archive', specialUse: '\\Archive' }],
];

/**
 * The example beside a Layout choice. `layoutMode`, `sidebarDensity`, `emailListStyle`,
 * `listDensity`, `listPreviewLines`: the other settings it is drawn with; `accounts`: sample
 * accounts (`{ id, name, email }`) with `accountColor(account)`; `groupIcon`: the emoji the Group rows
 * sample wears, if the person gave one to a group; `chatSample`: the chat view's
 * sample conversation; `listSample({ density, previewLines, singleLine })`: the app's own list
 * rows over sample messages (SampleRows without it).
 */
export function WorkspacePreviewView({ setting, value, label, disabled, layoutMode, sidebarDensity, emailListStyle,
  listDensity, listPreviewLines, accounts = [], accountColor, groupIcon = null, chatSample, listSample, messages = null, accountMarks = ['tint', 'bar', 'sidebar'] }) {
  const t = useT();
  let content;
  if (setting === 'accountRowMarks') {
    content = <AccountMarksSample marks={value} sidebar={accountMarks.includes('sidebar')} />;
  } else if (setting === 'viewStyle' || setting === 'layoutMode') {
    content = <PanePreview chatSample={chatSample} chat={setting === 'viewStyle' && value === 'chat'} below={(setting === 'layoutMode' ? value : layoutMode) === 'two-column'} messages={messages} />;
  } else if (setting === 'sidebarDensity') {
    content = <div className="sidebar-density-preview" data-sidebar-density={value} aria-hidden="true">
      <div>
        <span className="preview-pane-label">{t('workspace.accounts')}</span>
        {accounts.slice(0, 2).map((account, index) => <div key={account.id} className={`sidebar-account-row ${index === 0 ? 'sidebar-account-selected' : ''}`}>
          <span className="sidebar-account-open">
            <span className="sidebar-account-avatar">{account.name[0]}</span>
            <span className="sidebar-account-label"><span className="sidebar-account-name">{account.name}</span><span className="sidebar-account-address">{account.email}</span></span>
          </span>
        </div>)}
      </div>
      <div>
        <span className="preview-pane-label">{t('sidebar.folders')}</span>
        {[[Inbox, 'sidebar.inbox'], [Archive, 'common.archiveFolder'], [Send, 'list.sent']].map(([Icon, key]) =>
          <span key={key} className="sidebar-folder-row flex items-center gap-2 px-2 py-1.5 mb-1"><Icon size={16} /><span className="text-sm truncate">{t(key)}</span></span>)}
      </div>
    </div>;
  } else if (setting === 'viewCountMode') {
    // Two sample views, one with unread mail, badged as the sidebar badges them.
    const badge = (unread, total) => value === 'total' || (value === 'both' && !unread)
      ? <span className="sidebar-view-count">{total}</span>
      : unread ? <span className="sidebar-unread-count">{value === 'both' ? `${unread}/${total}` : unread}</span> : null;
    content = <div className="sidebar-views-preview" aria-hidden="true">
      {[[Users, 'workspace.groupRowsSample', 3, 45], [Reply, 'views.builtin.needs-reply', 0, 7]].map(([Icon, key, unread, total]) =>
        <span key={key} className="sidebar-view-row"><Icon size={14} /><span className="sidebar-view-name">{t(key)}</span>{badge(unread, total)}</span>)}
    </div>;
  } else if (setting === 'viewFolderMode') {
    // An open view and the folders under it: none when folded behind the chevron, the Inbox alone, or all of them.
    const folders = value === 'all' ? [[Inbox, 'sidebar.inbox'], [Send, 'list.sent'], [Archive, 'common.archiveFolder']] : value === 'inbox' ? [[Inbox, 'sidebar.inbox']] : [];
    content = <div className="sidebar-views-preview" aria-hidden="true">
      <span className="sidebar-view-line is-active">
        <span className="sidebar-view-row is-active"><Users size={14} /><span className="sidebar-view-name">{t('workspace.groupRowsSample')}</span></span>
        {value === 'fold' && <span className="sidebar-fold-toggle"><ChevronRight size={14} /></span>}
      </span>
      {folders.map(([Icon, key]) => <span key={key} className="sidebar-view-row sidebar-view-folder-row"><Icon size={14} /><span className="sidebar-view-name">{t(key)}</span></span>)}
    </div>;
  } else if (setting === 'sidebarBackupStatusLocation') {
    content = <div className="sidebar-backup-preview" data-sidebar-density={sidebarDensity} aria-hidden="true">
      {accounts.slice(0, 2).map((account, index) => <div key={account.id} className="sidebar-account-row">
        <span className="sidebar-account-open">
          <span className="sidebar-account-avatar" style={{ backgroundColor: accountColor?.(account) }}>{account.name[0]}</span>
          <span className="sidebar-account-label"><span className="sidebar-account-name">{account.email}</span></span>
        </span>
        {value !== 'hidden' && <span className="sidebar-backup-status" data-location={value} data-health={index ? 'warning' : 'success'}>
          {index ? <AlertCircle size={12} /> : <CheckCircle2 size={12} />}
        </span>}
      </div>)}
    </div>;
  } else if (setting === 'sidebarGroupStyle') {
    // All Inboxes, a group in the chosen look, two of its accounts: the arrow or badge in line
    // with the All Inboxes icon and the avatars.
    // The sidebar's own small fold button look: on the left, or ending the row in 'trailing'.
    const fold = <span className="sidebar-fold-toggle"><ChevronDown size={14} /></span>;
    content = <div className="sidebar-group-preview" data-sidebar-density={sidebarDensity} aria-hidden="true">
      <div className="sidebar-account-row sidebar-unified-row"><span className="sidebar-unified-icon"><Inbox size={17} /></span><span className="sidebar-account-name">{t('sidebar.allInboxes')}</span></div>
      <div className="sidebar-account-row sidebar-group-row" data-group-style={value} data-fold-side={value === 'trailing' ? 'right' : 'left'}>
        {value !== 'trailing' && fold}
        <span className="sidebar-group-open"><GroupMark style={value} color="#14b8a6" icon={groupIcon} /><span className="sidebar-group-label">{t('workspace.groupRowsSample')}</span></span>
        {value === 'trailing' && fold}
      </div>
      {accounts.slice(0, 2).map(account => <div key={account.id} className="sidebar-account-row">
        <span className="sidebar-account-open">
          <span className="sidebar-account-avatar" style={{ backgroundColor: accountColor?.(account) }}>{account.name[0]}</span>
          <span className="sidebar-account-label"><span className="sidebar-account-name">{account.email}</span></span>
        </span>
      </div>)}
    </div>;
  } else if (setting === 'sidebarStyle') {
    content = <div className={`preview-navigation ${value === 'tagcloud' ? 'preview-navigation-bubbles' : ''}`}>
      <div><span className="preview-pane-label">{t('workspace.accounts')}</span><span className="preview-nav-item preview-nav-active"><span className="preview-account-initial">P</span>Prime Cut Studio</span><span className="preview-nav-item"><span className="preview-account-initial">R</span>Rowan Marsh</span></div>
      <div className="preview-folder-navigation"><span className="preview-pane-label">{t('sidebar.folders')}</span><span className="preview-nav-item preview-nav-active"><Inbox aria-hidden="true" size={13} />{t('sidebar.inbox')}</span><span className="preview-nav-item"><Archive aria-hidden="true" size={13} />{t('common.archiveFolder')}</span><span className="preview-nav-item"><Send aria-hidden="true" size={13} />{t('list.sent')}</span></div>
    </div>;
  } else if (setting === 'folderIconStyle') {
    // A few folders drawn as the sidebar and the phone's drawer draw them, in the chosen look.
    content = <div className="preview-folder-sample" aria-hidden="true">
      {FOLDER_SAMPLE.map(([Icon, key, node]) => <span key={key} className="preview-folder-sample-row">
        <Icon size={15} style={{ color: folderIconColor(node, { style: value }) }} /><span>{t(key)}</span>
      </span>)}
    </div>;
  } else if (setting === 'listPreviewLines' || setting === 'listDensity') {
    // One sample for both, in the row layout the list is set to.
    const lines = (setting === 'listPreviewLines' ? value : listPreviewLines) || 0;
    const density = (setting === 'listDensity' ? value : listDensity) === 'compact' ? 'compact' : 'comfortable';
    content = <ListSample singleLine={emailListStyle === 'default'} density={density} previewLines={lines} listSample={listSample} messages={messages} />;
  } else {
    content = <SampleRows singleLine={value === 'default'} messages={messages}
      {...(ReviewMailSample ? { density: listDensity, previewLines: listPreviewLines } : {})} />;
  }
  return <PreviewFrame label={label} note={disabled ? t('settings.preview.savedEmailLayout') : undefined}>{content}</PreviewFrame>;
}

/**
 * Account marks' sample: two All Inboxes rows of two sample accounts, each tinted and/or barred in
 * its account's colour as `marks` asks, and (`sidebar`: desktop) the two accounts beside them, the
 * first lit for the row the pointer is on when the sidebar light is on.
 */
function AccountMarksSample({ marks, sidebar }) {
  const t = useT();
  const cast = SAMPLE_SIDEBAR_DATA.accounts.slice(0, 2);
  const rows = [[cast[0], 'Nell Okafor', 'settings.preview.subject'], [cast[1], 'Priya Raines', 'preview.row4.subject']];
  return <div className="account-marks-sample" aria-hidden="true">
    {sidebar && <div className="account-marks-sample-sidebar">
      {cast.map((account, index) => <div key={account.id} className={`sidebar-account-row${marks.sidebar && index === 0 ? ' sidebar-account-pointed' : ''}`}>
        <span className="sidebar-account-open">
          <span className="sidebar-account-avatar" style={{ backgroundColor: account.color }}>{account.name[0]}</span>
          <span className="sidebar-account-label"><span className="sidebar-account-name">{account.name}</span></span>
        </span>
      </div>)}
    </div>}
    <div className="account-marks-sample-list">
      {rows.map(([account, sender, subjectKey], index) => <div key={sender} className="account-marks-sample-row">
        {marks.tint && <span data-sample-account-tint className="account-marks-sample-tint" style={{ '--row-account': account.color }} />}
        {marks.bar && <span data-sample-account-bar className="account-marks-sample-bar" style={{ backgroundColor: account.color }} />}
        <strong>{sender}</strong><span>{t(subjectKey)}</span>
        {sidebar && marks.sidebar && index === 0 && <MousePointer2 aria-hidden="true" size={15} />}
      </div>)}
    </div>
  </div>;
}

/** The icon each sample folder wears; a folder the person made gets the plain one. */
const FOLDER_ICONS = { inbox: Inbox, sent: Send, drafts: FileText, archive: Archive };

/**
 * What SidebarLayoutPreview draws: `accounts` (`{ id, name, initial?, color, unread? }`, at least
 * one), `folders` (PREVIEW_FOLDERS' shape; `id: 'inbox'` is the current one) and `messages`
 * (`{ id?, sender, subject | subjectKey, unread? }`). Names and subjects may be nodes, so a caller
 * with real mail can hand them in masked. Settings draws the sample cast.
 */
export const SAMPLE_SIDEBAR_DATA = Object.freeze({
  accounts: PREVIEW_ACCOUNTS.map((account, index) => ({
    id: account.id, name: account.name, color: PREVIEW_ACCOUNT_LOOK[index].color, unread: PREVIEW_ACCOUNT_LOOK[index].unread,
  })),
  folders: PREVIEW_FOLDERS,
  messages: PREVIEW_MESSAGES,
});

/**
 * A bounded mini window for one accounts and folders pair: the sidebar as that mode draws it
 * beside three messages of the list, over `data` (SAMPLE_SIDEBAR_DATA, the cast of
 * PREVIEW_ACCOUNTS: accounts with their unread counts, folders, pins, message rows), visible even
 * before selecting it. A switcher has no list for folders to sit under or open from: they take
 * their own section, as in the sidebar. The daily tips hand in the person's own (`data`).
 */
export function SidebarLayoutPreview({ accounts = 'list', folders = 'shared', data = SAMPLE_SIDEBAR_DATA }) {
  const t = useT();
  const switcher = accounts === 'switcher';
  const shown = switcher && (folders === 'nested' || folders === 'tree') ? 'separate' : folders;
  const heading = key => <span className="sidebar-layout-sample-heading">{t(key)}</span>;
  const count = n => n > 0 ? <b className="sidebar-layout-sample-count">{n}</b> : null;
  const cast = data.accounts;
  const initial = account => account.initial ?? String(account.name)[0];
  const accountRow = (index, { active = false, chevron = null } = {}) => {
    const account = cast[index];
    if (!account) return null;
    const Chevron = chevron === 'open' ? ChevronDown : ChevronRight;
    return <span key={account.id} className={`sidebar-layout-sample-row sidebar-layout-sample-account ${active ? 'sidebar-layout-sample-active' : ''}`}>
      <AccountAvatar className="sidebar-layout-sample-avatar" color={account.color} style={{ color: '#fff' }} initial={initial(account)} />
      <span className="sidebar-layout-sample-name">{account.name}</span>
      {count(account.unread)}
      {chevron && <Chevron size={12} className="sidebar-layout-sample-chevron" data-open={chevron === 'open' ? 'true' : undefined} />}
    </span>;
  };
  const folderRow = (folder, { pin = false, indent = false } = {}) => {
    const Icon = FOLDER_ICONS[folder.id] || Folder;
    return <span key={folder.id} className={`sidebar-layout-sample-row sidebar-layout-sample-folder ${folder.id === 'inbox' ? 'sidebar-layout-sample-current' : ''} ${indent ? 'sidebar-layout-sample-indent' : ''}`}>
      <Icon size={12} />
      <span className="sidebar-layout-sample-name">{folder.key ? t(folder.key) : folder.name}</span>
      {pin && folder.pinned && <Pin size={10} className="sidebar-layout-sample-pin" />}
      {count(folder.unread)}
    </span>;
  };
  const moreRow = (key, n, indent) => <span key={key} className={`sidebar-layout-sample-row sidebar-layout-sample-more ${indent ? 'sidebar-layout-sample-indent' : ''}`}>
    <ChevronRight size={11} /><span className="sidebar-layout-sample-name">{t(key, { count: n })}</span>
  </span>;
  // The folders a mode shows, the rest behind its one row.
  const keep = { pinned: folder => folder.id === 'inbox' || folder.pinned, smart: folder => folder.id === 'inbox' || folder.unread || folder.pinned };
  const folderRows = (mode, indent) => {
    if (mode !== 'pinned' && mode !== 'smart') return data.folders.map(folder => folderRow(folder, { pin: true, indent }));
    const visible = data.folders.filter(keep[mode]);
    return [...visible.map(folder => folderRow(folder, { pin: mode === 'pinned', indent })),
      moreRow(mode === 'pinned' ? 'sidebar.moreFolders' : 'sidebar.quietFolders', data.folders.length - visible.length, indent)];
  };
  const everyAccount = (options = {}) => cast.map((_, index) => accountRow(index, options));
  const otherAccounts = (options = {}) => cast.slice(1).map((_, index) => accountRow(index + 1, options));
  const switcherBox = <span className="sidebar-layout-sample-switcher">
    <span className="sidebar-layout-sample-avatar" style={{ backgroundColor: cast[0].color, color: '#fff' }}>{initial(cast[0])}</span>
    <span className="sidebar-layout-sample-name">{cast[0].name}</span><ChevronDown size={13} />
  </span>;

  let sidebar;
  if (shown === 'nested' || shown === 'pinned' || shown === 'smart') {
    // Folders open right under the selected account, the other accounts below them.
    const mode = shown === 'nested' ? 'nested' : shown;
    const rows = mode === 'nested' ? data.folders.slice(0, 4).map(folder => folderRow(folder, { pin: true, indent: true })) : folderRows(mode, true);
    sidebar = <span className="sidebar-layout-sample-accounts sidebar-layout-sample-scroll">
      {accountRow(0)}{rows}{otherAccounts()}
    </span>;
    if (switcher) sidebar = <>{switcherBox}<span className="sidebar-layout-sample-folders sidebar-layout-sample-scroll">{heading('sidebar.folders')}{folderRows(mode, false)}</span></>;
  } else if (shown === 'tree') {
    sidebar = <span className="sidebar-layout-sample-accounts sidebar-layout-sample-scroll">
      {accountRow(0, { chevron: 'open' })}
      {data.folders.slice(0, 3).map(folder => folderRow(folder, { pin: true, indent: true }))}
      {otherAccounts({ chevron: 'closed' })}
    </span>;
  } else if (shown === 'tabs') {
    sidebar = switcher ? switcherBox : <span className="sidebar-layout-sample-accounts sidebar-layout-sample-scroll">{everyAccount({ active: false }).map((row, index) => index === 0 ? accountRow(0, { active: true }) : row)}</span>;
  } else if (shown === 'separate') {
    sidebar = <>
      {switcher ? switcherBox : <span className="sidebar-layout-sample-accounts sidebar-layout-sample-scroll">{everyAccount()}</span>}
      <span className="sidebar-layout-sample-folders sidebar-layout-sample-scroll">{heading('sidebar.folders')}{folderRows('shared', false)}</span>
    </>;
  } else {
    // Shared: one scroll, accounts then the selected account's folders.
    sidebar = switcher
      ? <>{switcherBox}<span className="sidebar-layout-sample-folders sidebar-layout-sample-scroll">{heading('sidebar.folders')}{folderRows('shared', false)}</span></>
      : <span className="sidebar-layout-sample-accounts sidebar-layout-sample-scroll">{everyAccount()}{heading('sidebar.folders')}{folderRows('shared', false)}</span>;
  }

  const chips = <span className="sidebar-layout-sample-chips">
    {data.folders.slice(0, 3).map(folder => <span key={folder.id}
      className={`sidebar-layout-sample-chip ${folder.id === 'inbox' ? 'sidebar-layout-sample-chip-on' : ''}`}>
      {folder.pinned && folder.name && <Pin size={9} className="sidebar-layout-sample-pin" />}{folder.key ? t(folder.key) : folder.name}{folder.id === 'inbox' && folder.unread ? ` ${folder.unread}` : null}
    </span>)}
    <span className="sidebar-layout-sample-chip">···</span>
  </span>;
  const list = <span className="sidebar-layout-sample-list">
    {shown === 'tabs' && chips}
    {data.messages.map(message => <span key={message.id ?? message.sender} className="sidebar-layout-sample-row sidebar-layout-sample-message" data-unread={message.unread ? 'true' : undefined}>
      <b>{message.sender}</b><span>{message.subjectKey ? t(message.subjectKey) : message.subject}</span>
    </span>)}
  </span>;

  return <span className={`sidebar-layout-sample sidebar-layout-sample-${shown}`} data-sidebar-preview-accounts={accounts}
    data-sidebar-preview-folders={shown} aria-hidden="true">
    <span className="sidebar-layout-sample-header">MailVault<span>···</span></span>
    <span className="sidebar-layout-sample-body">
      <span className="sidebar-layout-sample-sidebar">{sidebar}</span>
      {list}
    </span>
  </span>;
}

/**
 * Settings' sample of Customize Sidebar: the shortcuts left shown, above or below the accounts,
 * and the bottom bar when it is on. `hidden`, `at`, `footer` as the settings store holds them.
 */
export function SidebarItemsPreview({ hidden = {}, at = 'top', footer = true }) {
  const t = useT();
  const shortcuts = [
    ['scheduled', Clock, 'scheduled.sidebar.label'], ['insights', Network, 'insights.title'],
    ['views', Layers, 'views.section'], ['notes', StickyNote, 'notes.title'], ['contacts', Users, 'contacts.title'],
  ].filter(([key]) => !hidden[key]).map(([key, Icon, label]) => <span className="sidebar-layout-sample-row" key={key}>
    <Icon size={13} /><span>{t(label)}</span>
  </span>);
  const accounts = <>
    {['Prime Cut Studio', 'Rowan Marsh', 'Nell Okafor'].map((name, index) => <span className={`sidebar-layout-sample-row ${index === 0 ? 'sidebar-layout-sample-active' : ''}`} key={name}>
      <span className="sidebar-layout-sample-avatar">{name[0]}</span><span>{name}</span>
    </span>)}
  </>;
  return <span className="sidebar-layout-sample sidebar-layout-sample-items" data-sidebar-items-preview={at} aria-hidden="true">
    <span className="sidebar-layout-sample-header">MailVault<span>···</span></span>
    <span className="sidebar-layout-sample-body">
      <span className="sidebar-layout-sample-scroll">{at === 'bottom' ? <>{accounts}{shortcuts}</> : <>{shortcuts}{accounts}</>}</span>
    </span>
    {footer && <span className="sidebar-layout-sample-footer"><Timer size={13} /><span>{t('focus.title')}</span></span>}
  </span>;
}

/**
 * A conversation of three in the list as `value` (a threadMode) draws it, and the next message.
 * `messages`: the person's own (`{ sender, subject }`, nodes allowed): the first two take turns in
 * the thread, under the first one's subject, and the third is the next row. Nell, Rowan and Priya
 * without.
 */
export function ThreadSample({ value, messages = null }) {
  const t = useT();
  const [first, second = first, next = second] = messages || [];
  const thread = messages
    ? { names: <>{first.sender}, {second.sender}</>, senders: [first.sender, second.sender, first.sender], subject: subjectOf(t, first) }
    : { names: 'Nell, Rowan', senders: ['Nell', 'Rowan', 'Nell'], subject: t('settings.preview.subject') };
  const after = messages ? { sender: next.sender, subject: subjectOf(t, next) } : { sender: 'Priya', subject: t('preview.row4.subject') };
  return <div className="preview-thread-list">
    {value !== 'flat' && <div className="preview-thread-summary">{value === 'expandable' && <ChevronDown aria-hidden="true" size={14} />}<strong>{thread.names}</strong><span>{thread.subject}</span><span className="preview-count">3</span></div>}
    {value !== 'grouped' && <div className={value === 'expandable' ? 'preview-thread-members' : ''}>
      {thread.senders.map((sender, index) => <div className="preview-thread-message" key={index}><Cloud aria-hidden="true" size={13} className="text-mail-server" /><strong>{sender}</strong><span>{thread.subject}</span></div>)}
    </div>}
    {value === 'grouped' && <div className="preview-thread-message"><strong>{after.sender}</strong><span>{after.subject}</span></div>}
  </div>;
}

export function ReadingPreview({ setting, value, label }) {
  const t = useT();
  const { formatTime } = useViewEnv();
  let content;
  if (setting === 'threadMode') {
    content = <ThreadSample value={value} />;
  } else if (setting === 'threadSortOrder') {
    const messages = [{ sender: 'Nell', text: 'question', date: FIRST_REPLY }, { sender: 'Rowan', text: 'answer', date: SAMPLE_DATE }];
    if (value === 'newest-first') messages.reverse();
    content = <div className="preview-conversation">{messages.map(message => <div key={message.sender} className="preview-reply"><div><strong>{message.sender}</strong><span>{formatTime(message.date)}</span></div><p>{t(`settings.preview.${message.text}`)}</p></div>)}</div>;
  } else if (setting === 'signatureDisplay') {
    content = <div className="preview-signatures">{['question', 'followup'].map((text, index) => {
      const visible = value === 'always-show' || (value === 'smart' && index === 0);
      return <div className="preview-reply" key={text}><div><strong>Nell Okafor</strong><span>{formatTime(index ? SAMPLE_DATE : FIRST_REPLY)}</span></div><p>{t(`settings.preview.${text}`)}</p>
        {visible ? <div className="preview-signature">Nell Okafor<br />Prime Cut Studio</div> : value !== 'always-hide' && <span className="preview-signature-toggle">▸ {t('util.iframeQuoteFolding.showSignature')}</span>}
      </div>;
    })}</div>;
  } else if (setting === 'emailRowHighlight') {
    content = ReviewMailSample ? <ReviewMailSample highlight={value} messages={[
      { sender: 'Nell Okafor', subject: t('settings.preview.openMessage'), snippet: t('listPreview.sample') },
      { sender: 'Priya Raines', subject: t('settings.preview.pointerHere'), snippet: t('listPreview.sample') },
    ]} /> : <div className="preview-highlight">
      <div className={`preview-highlight-row ${listRowGround({ highlight: value, selected: true, markedPad: '', restPad: '' })}`}><strong>Nell Okafor</strong><span>{t('settings.preview.openMessage')}</span></div>
      <div className={`preview-highlight-row ${value === 'hover' ? 'bg-mail-surface-hover' : ''}`}><strong>Priya Raines</strong><span>{t('settings.preview.pointerHere')}<MousePointer2 aria-hidden="true" size={15} /></span></div>
    </div>;
  } else {
    content = <div className="preview-actions">{[[Reply, 'emailActionBar.reply'], [Archive, 'common.archive']].map(([Icon, key], index) => <span key={key} role="img" aria-label={t(key)} className={`email-action-button ${index === 0 ? 'email-action-primary' : ''}`}>
      {value !== 'text-only' && <Icon aria-hidden="true" size={15} />}{value !== 'icon-only' && <span>{t(key)}</span>}
    </span>)}</div>;
  }
  return <PreviewFrame label={label}>{content}</PreviewFrame>;
}

export function DateTimePreview({ time = false, label }) {
  // The container subscribes to the formatting preferences: the formatters read them now.
  const { formatTime, formatDateOnly } = useViewEnv();
  const formatted = time ? formatTime(SAMPLE_DATE) : formatDateOnly(SAMPLE_DATE, { alwaysShowYear: true });
  return <PreviewFrame label={label}><div className="preview-date"><span>Nell Okafor</span><strong>{formatted}</strong></div></PreviewFrame>;
}

/** What opens after a delete (`value`, Behavior's choice): the next sample message, or nothing. */
export function AfterDeletePreviewView({ value }) {
  const t = useT();
  return <figure className="onboarding-after-delete-sample" aria-label={t('settings.behavior.afterDeleting')}>
    <figcaption>{t('settings.preview.example')}</figcaption>
    {value && value !== 'none' ? <p><strong>{AFTER_DELETE_SAMPLE.sender}</strong><br />{t(AFTER_DELETE_SAMPLE.subjectKey)}</p> : <p><FileText size={15} aria-hidden="true" />{t('viewer.selectEmailRead')}</p>}
  </figure>;
}

/** The selected Chat topic fills the pane; people/topics are earlier screens. */
export function SampleConversationView({ compact = false }) {
  const t = useT();
  const { formatTime } = useViewEnv();
  const messages = sampleConversation(t, formatTime).slice(0, compact ? 2 : 3);
  return <div className="sample-chat">
    <div className="sample-chat-heading">
      <ArrowLeft size={15} aria-hidden="true" />
      <div><strong>{t('settings.preview.subject')}</strong><span>{CONVERSATION_CONTACT} · {t('common.messageCount', { count: messages.length })}</span></div>
    </div>
    <div className="sample-chat-messages">
      {messages.map(message => <div key={message.id} className={`sample-chat-message ${message.sent ? 'sample-chat-sent' : ''}`}>
        <p>{message.text}</p><span>{message.time}</span>
      </div>)}
    </div>
  </div>;
}
