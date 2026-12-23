// Settings > Appearance > Layout as a view. `values`: the layout settings by key; `onChange(key,
// value)` sets one. `rows`: the keys this app shows (desktop all; the phone those a phone layout
// has). `preview`: the extra props WorkspacePreviewView draws with (sample accounts, chat sample,
// the app's own list rows). `hintKeys`: catalog keys a host uses in place of an option's own hint
// (`'<row key>.<value>'` to a key), where desktop's wording names a pointer the host has not got.
// Message list density and preview lines sit together and share one sample, under the pair. A
// hint that follows the choice keeps the height of its longest, so a change moves nothing.
import { version } from '../../../../package.json';
import React, { useId } from 'react';
import { Check, Columns, Rows } from 'lucide-react';
import { SettingRow } from '../../ui/SettingRow';
import { ToggleSwitch } from '../../ui/ToggleSwitch';
import { SidebarItemsPreview, SidebarLayoutPreview, WorkspacePreviewView } from './PreviewViews';
import { SIDEBAR_ACCOUNTS, SIDEBAR_FOLDERS } from '../../../utils/sidebarLayouts';
import { SHORTCUT_LABELS, SIDEBAR_SHORTCUTS, normalizeSidebarHidden } from '../../../utils/sidebarCustomize';
import { ACCOUNT_ROW_MARKS, normalizeAccountRowMarks } from '../../../utils/accountRowMarks';
import { useT } from './viewContext';

const PREVIEW_LINE_CHOICES = [[0, 'listPreview.off'], [1, 'listPreview.one'], [2, 'listPreview.two'], [3, 'listPreview.three']];

const GROUPS = [
  { key: 'viewStyle', titleKey: 'workspace.mailExperience',
    options: [['list', 'emailView', 'emailViewHint'], ['chat', 'chatView', 'chatViewHint']] },
  { key: 'layoutMode', titleKey: 'workspace.readingPane', chatDisables: true,
    options: [['three-column', 'besideList', 'besideListHint', Columns], ['two-column', 'belowList', 'belowListHint', Rows]] },
  // How accounts show, then where folders sit: two choices, each drawn with the other as set.
  { key: 'sidebarAccounts', titleKey: 'workspace.sidebarAccounts' },
  { key: 'sidebarFolders', titleKey: 'workspace.sidebarFolders' },
  // Customize Sidebar's choices, reachable without its menu: each shortcut, where they sit, the bottom bar.
  { key: 'sidebarItems', titleKey: 'workspace.sidebarItems' },
  // A saved view's folders and badge in the sidebar (SidebarViews).
  { key: 'viewFolderMode', titleKey: 'workspace.viewFolders',
    options: [['fold', 'viewFoldersFold', 'viewFoldersFoldHint'], ['inbox', 'viewFoldersInbox', 'viewFoldersInboxHint'], ['all', 'viewFoldersAll', 'viewFoldersAllHint']] },
  { key: 'viewCountMode', titleKey: 'workspace.viewCounts',
    options: [['unread', 'viewCountsUnread', 'viewCountsUnreadHint'], ['total', 'viewCountsTotal', 'viewCountsTotalHint'], ['both', 'viewCountsBoth', 'viewCountsBothHint']] },
  { key: 'sidebarDensity', titleKey: 'workspace.sidebarDensity',
    options: [['comfortable', 'sidebarDensityComfortable', 'sidebarDensityComfortableHint'], ['compact', 'sidebarDensityCompact', 'sidebarDensityCompactHint']] },
  // The message list's rows, the same two choices beside the sidebar's, then their preview lines.
  { key: 'listDensity', titleKey: 'workspace.listDensity', chatDisables: true,
    options: [['comfortable', 'sidebarDensityComfortable', 'listDensityComfortableHint'], ['compact', 'sidebarDensityCompact', 'listDensityCompactHint']] },
  { key: 'listPreviewLines', titleKey: 'listPreview.title', chatDisables: true },
  { key: 'folderIconStyle', titleKey: 'workspace.folderIcons',
    options: [['colorful', 'folderIconsColorful', 'folderIconsColorfulHint'], ['theme', 'folderIconsTheme', 'folderIconsThemeHint']] },
  // An account group's row: its colour as a tinted glyph or a badge, the fold arrow first or last.
  { key: 'sidebarGroupStyle', titleKey: 'workspace.groupRows',
    options: [['tinted', 'groupRowsTinted', 'groupRowsTintedHint'], ['bubble', 'groupRowsBubble', 'groupRowsBubbleHint'], ['trailing', 'groupRowsTrailing', 'groupRowsTrailingHint']] },
  { key: 'sidebarBackupStatusLocation', titleKey: 'workspace.backupStatusLocation',
    options: [['avatar', 'backupStatusAvatar', 'backupStatusAvatarHint'], ['row', 'backupStatusRow', 'backupStatusRowHint'], ['hidden', 'backupStatusHidden', 'backupStatusHiddenHint']] },
  { key: 'sidebarStyle', titleKey: 'workspace.navigation',
    options: [['list', 'navigationList', 'navigationListHint'], ['tagcloud', 'navigationBubbles', 'navigationBubblesHint']] },
  { key: 'emailListStyle', titleKey: 'workspace.messageRows', chatDisables: true,
    options: [['compact', 'twoLineRows', 'twoLineRowsHint'], ['default', 'singleLineRows', 'singleLineRowsHint']] },
  // How a row of a list spanning accounts names its account: three switches (AccountMarksRow).
  { key: 'accountRowMarks', titleKey: 'workspace.accountMarks', chatDisables: true },
];
// Appearance's three layout tabs, each a list of these rows in the order it shows them. The
// sidebar's Structure (what is in it, where folders sit) comes before its Look (how it is drawn).
export const WINDOW_ROWS = ['viewStyle', 'layoutMode', 'sidebarStyle', 'showMenuBar'];
export const SIDEBAR_STRUCTURE_ROWS = ['sidebarAccounts', 'sidebarFolders', 'sidebarItems', 'viewFolderMode'];
export const SIDEBAR_LOOK_ROWS = ['sidebarDensity', 'viewCountMode', 'folderIconStyle', 'sidebarGroupStyle', 'sidebarBackupStatusLocation'];
export const SIDEBAR_ROWS = [...SIDEBAR_STRUCTURE_ROWS, ...SIDEBAR_LOOK_ROWS];
export const LIST_ROWS = ['listDensity', 'listPreviewLines', 'emailListStyle', 'accountRowMarks'];
export const WORKSPACE_ROWS = [...WINDOW_ROWS, ...SIDEBAR_ROWS, ...LIST_ROWS];

/**
 * Settings' side of Customize Sidebar: a switch per shortcut (on: shown), above or below the
 * accounts, All Inboxes, the bottom bar, its links, and the download progress with where it sits. `values.sidebarHidden` etc. are the settings store's.
 */
function SidebarItemsRow({ values, onChange }) {
  const t = useT();
  const hidden = normalizeSidebarHidden(values.sidebarHidden);
  const at = values.sidebarShortcutsAt === 'bottom' ? 'bottom' : 'top';
  const footer = values.sidebarFooter !== false;
  const progressAt = values.sidebarProgressAt === 'top' ? 'top' : 'bottom';
  const item = (name, shown, toggle, testId) => <div key={testId} className="sidebar-items-choice">
    <span>{name}</span>
    <ToggleSwitch active={shown} label={t(shown ? 'sidebar.customize.hide' : 'sidebar.customize.show', { name })} testId={testId} onClick={toggle} />
  </div>;
  return <SettingRow label={t('workspace.sidebarItems')} description={t('workspace.sidebarItemsHint')} className="sidebar-items-setting"
    preview={<SidebarItemsPreview hidden={hidden} at={at} footer={footer} />}>
    <div className="sidebar-items-choices" data-testid="sidebar-items">
      {SIDEBAR_SHORTCUTS.map(key => item(t(SHORTCUT_LABELS[key]), !hidden[key],
        () => onChange('sidebarHidden', { ...hidden, [key]: !hidden[key] }), `sidebar-item-${key}`))}
      <div role="group" className="settings-segments" aria-label={t('sidebar.customize.position')}>
        {[['top', 'sidebar.customize.above'], ['bottom', 'sidebar.customize.below']].map(([value, label]) => (
          <button type="button" key={value} aria-pressed={at === value} onClick={() => onChange('sidebarShortcutsAt', value)}>{t(label)}</button>
        ))}
      </div>
      {item(t('sidebar.allInboxes'), !hidden.allInboxes, () => onChange('sidebarHidden', { ...hidden, allInboxes: !hidden.allInboxes }), 'sidebar-item-allInboxes')}
      {item(t('sidebar.customize.bottomBar'), footer, () => onChange('sidebarFooter', !footer), 'sidebar-item-footer')}
      {item(t('sidebar.customize.links'), !hidden.links, () => onChange('sidebarHidden', { ...hidden, links: !hidden.links }), 'sidebar-item-links')}
      {item(t('sidebar.mailvaultVersion', { version: version.split('-')[0] }), !hidden.version, () => onChange('sidebarHidden', { ...hidden, version: !hidden.version }), 'sidebar-item-version')}
      {item(t('sidebar.customize.progress'), !hidden.progress, () => onChange('sidebarHidden', { ...hidden, progress: !hidden.progress }), 'sidebar-item-progress')}
      {!hidden.progress && <div role="group" className="settings-segments" aria-label={t('sidebar.customize.progressPosition')}>
        {[['top', 'sidebar.customize.progressTop'], ['bottom', 'sidebar.customize.progressBottom']].map(([value, label]) => (
          <button type="button" key={value} aria-pressed={progressAt === value} onClick={() => onChange('sidebarProgressAt', value)}>{t(label)}</button>
        ))}
      </div>}
    </div>
  </SettingRow>;
}

const MARK_LABELS = { tint: 'workspace.accountMarksTint', bar: 'workspace.accountMarksBar', sidebar: 'workspace.accountMarksSidebar' };

/**
 * Account marks (utils/accountRowMarks.js): a switch per mark `offered` (the phone has no pointer,
 * so no sidebar light), any mix of them or none, over one sample that draws the mix.
 */
function AccountMarksRow({ values, onChange, offered, disabled }) {
  const t = useT();
  const marks = normalizeAccountRowMarks(values.accountRowMarks);
  const label = t('workspace.accountMarks');
  return <SettingRow label={label} description={disabled ? undefined : t('workspace.accountMarksHint')} className="sidebar-items-setting"
    preview={<WorkspacePreviewView setting="accountRowMarks" value={marks} label={label} disabled={disabled} accountMarks={offered} />}>
    <div className="sidebar-items-choices" data-testid="account-row-marks">
      {offered.map(mark => <div key={mark} className="sidebar-items-choice">
        <span>{t(MARK_LABELS[mark])}</span>
        <ToggleSwitch active={marks[mark]} label={t(MARK_LABELS[mark])} testId={`account-row-mark-${mark}`} disabled={disabled}
          onClick={() => onChange('accountRowMarks', { ...marks, [mark]: !marks[mark] })} />
      </div>)}
    </div>
  </SettingRow>;
}

/**
 * One of the sidebar's two layout choices (`part`: `sidebarAccounts` or `sidebarFolders`), a card
 * per option whose sample draws it with the other choice as set. Folders under the account (and
 * the account tree) need the account list, so those cards are off while the switcher is chosen,
 * and say so.
 */
// Folders that sit under the accounts need the account list; a switcher has none.
const needsList = value => value === 'nested' || value === 'tree';

function SidebarPartRow({ part, values, onChange, choiceId, folderModes = SIDEBAR_FOLDERS }) {
  const t = useT();
  const accounts = values.sidebarAccounts === 'switcher' ? 'switcher' : 'list';
  // `folderModes`: the folder modes this app draws (the phone: all, pinned only, tabs); any other reads as the first.
  const folders = folderModes.includes(values.sidebarFolders) ? values.sidebarFolders : folderModes[0];
  const options = part === 'sidebarAccounts' ? SIDEBAR_ACCOUNTS : folderModes;
  const current = part === 'sidebarAccounts' ? accounts : needsList(folders) && accounts === 'switcher' ? 'separate' : folders;
  return <SettingRow label={t(`workspace.${part}`)} className="sidebar-layout-setting">
    <div role="group" className="sidebar-layout-choices">
      {options.map(value => {
        const suffix = value[0].toUpperCase() + value.slice(1);
        const label = t(`workspace.${part}${suffix}`);
        const hintId = `${choiceId}-${part}-${value}-hint`;
        const disabled = part === 'sidebarFolders' && needsList(value) && accounts === 'switcher';
        return <button key={value} type="button" className="sidebar-layout-choice" aria-label={label}
          aria-describedby={hintId} aria-pressed={current === value} disabled={disabled}
          onClick={() => onChange(part, value)}>
          <SidebarLayoutPreview accounts={part === 'sidebarAccounts' ? value : disabled ? 'list' : accounts}
            folders={part === 'sidebarFolders' ? value : folders} />
          <span className="sidebar-layout-choice-copy">
            <span className="sidebar-layout-choice-label">{label}<Check size={15} aria-hidden="true" /></span>
            <span id={hintId} className="sidebar-layout-choice-hint">{t(disabled ? 'workspace.sidebarFoldersNeedsList' : `workspace.${part}${suffix}Hint`)}</span>
          </span>
        </button>;
      })}
    </div>
  </SettingRow>;
}

/** The hint of the current choice among all of them, stacked: as tall as the longest. */
function StableHint({ hints, current }) {
  return <span className="setting-hint-stack">
    {[...new Set(hints)].map(hint => <span key={hint} aria-hidden={hint === current ? undefined : 'true'}>{hint}</span>)}
  </span>;
}

export function WorkspaceView({ values, onChange, rows = WORKSPACE_ROWS, windowIsNarrow = false, preview = {}, hintKeys = {}, folderModes = SIDEBAR_FOLDERS, accountMarks = ACCOUNT_ROW_MARKS }) {
  const t = useT();
  const choiceId = useId();
  const chat = values.viewStyle === 'chat';
  const previewLines = values.listPreviewLines;
  const shown = new Set(rows);
  const hintOf = (key, option) => t(hintKeys[`${key}.${option[0]}`] || `workspace.${option[2]}`);
  const previewOf = (key, value, label, disabled) => <WorkspacePreviewView {...preview} setting={key} value={value} label={label}
    disabled={disabled} layoutMode={values.layoutMode} sidebarDensity={values.sidebarDensity} emailListStyle={values.emailListStyle}
    listDensity={values.listDensity} listPreviewLines={previewLines} />;
  // Density and preview lines share one sample, under preview lines when both are here.
  const listLabel = t('workspace.messages');
  const known = rows.filter(key => GROUPS.some(group => group.key === key));
  // The sidebar's Structure and Look subheads, only when this page holds rows of both.
  const firstStructure = known.find(key => SIDEBAR_STRUCTURE_ROWS.includes(key));
  const firstLook = known.find(key => SIDEBAR_LOOK_ROWS.includes(key));
  const firstOff = chat ? known.find(key => GROUPS.find(group => group.key === key).chatDisables) : null;
  const renderRow = ({ key, titleKey, options, disabled }) => {
    if (key === 'listPreviewLines') return <SettingRow key={key} label={t('listPreview.title')}
      description={disabled ? undefined : <StableHint hints={[t('listPreview.linesHint'), t('listPreview.offHint')]} current={t(previewLines ? 'listPreview.linesHint' : 'listPreview.offHint')} />}
      preview={previewOf(key, previewLines, shown.has('listDensity') ? listLabel : t('listPreview.title'), disabled)}>
      <div role="group" className="settings-segments" data-testid="list-preview-lines">
        {PREVIEW_LINE_CHOICES.map(([value, choiceKey]) => (
          <button type="button" key={value} aria-pressed={previewLines === value} disabled={disabled}
            onClick={() => onChange('listPreviewLines', value)}>
            {t(choiceKey)}
          </button>
        ))}
      </div>
    </SettingRow>;
    if (key === 'sidebarItems') return <SidebarItemsRow key={key} values={values} onChange={onChange} />;
    if (key === 'accountRowMarks') return <AccountMarksRow key={key} values={values} onChange={onChange} offered={accountMarks} disabled={disabled} />;
    return key === 'sidebarAccounts' || key === 'sidebarFolders' ? (
      <SidebarPartRow key={key} part={key} values={values} onChange={onChange} choiceId={choiceId} folderModes={folderModes} />
    ) : (
      <SettingRow key={key} label={t(titleKey)} description={
        key === 'layoutMode' && !chat && windowIsNarrow
          ? t('settings.appearance.windowTooNarrowForThreeColumns')
          : disabled ? undefined : <StableHint hints={options.map(option => hintOf(key, option))}
            current={hintOf(key, options.find(([value]) => value === values[key]) || options[0])} />
      } preview={key === 'listDensity' && shown.has('listPreviewLines') ? undefined : previewOf(key, values[key], t(titleKey), disabled)}>
        <div role="group" className="settings-segments" aria-label={t(titleKey)}>
          {options.map(([value, label, , Icon]) => (
            <button type="button" key={value} aria-pressed={values[key] === value} disabled={disabled}
              onClick={() => onChange(key, value)}>
              {Icon && <Icon size={16} aria-hidden="true" />}{t(`workspace.${label}`)}
            </button>
          ))}
        </div>
      </SettingRow>
    );
  };
  return (
    <section className="settings-preference-group" data-testid="appearance-layout-section" aria-labelledby="workspace-settings-title">
      <h4 id="workspace-settings-title">{t('workspace.title')}</h4>
      {known.map(key => {
        const group = GROUPS.find(candidate => candidate.key === key);
        const subhead = !(firstStructure && firstLook) ? null
          : key === firstStructure ? t('workspace.sidebarStructure') : key === firstLook ? t('workspace.sidebarLook') : null;
        return <React.Fragment key={key}>
          {subhead && <h5 className="settings-subhead">{subhead}</h5>}
          {/* Why the rows from here on take no choice, before the first of them. */}
          {key === firstOff && <p role="note" className="mt-2 text-sm text-mail-text-muted">{t('workspace.emailViewOnly')}</p>}
          {renderRow({ ...group, disabled: group.chatDisables && chat })}
        </React.Fragment>;
      })}
      {shown.has('showMenuBar') && <SettingRow label={t('workspace.menuBar')} description={t('workspace.menuBarHint')}>
        <ToggleSwitch active={values.showMenuBar !== false} testId="show-menu-bar"
          onClick={() => onChange('showMenuBar', values.showMenuBar === false)} />
      </SettingRow>}
    </section>
  );
}
