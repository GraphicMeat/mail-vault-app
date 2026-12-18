// Settings > Appearance on the phone: desktop's Appearance views (src/components/settings/views)
// over the phone's preferences (`mobile.prefs.*` through the store's setPrefs; the engine's
// `settings.rs` PREFS). Each section is the desktop's, less the rows a phone has no use for
// (settingsManifest.js MOBILE_SETTINGS names them and why):
//
// - Colors: theme (with System, which the phone defaults to), palette, the home screen icon
//   (`mobile_app_icon` first, then `appIcon`, so a refused switch keeps the old one), and the
//   email viewer's theme.
// - Text: text size and font (prefs.js applyLook). Every font ships with the app; the phone
//   downloads none, so desktop's "More fonts" is not here.
// - Window: the mail view (with desktop's sample conversation for the chat view), and where a
//   split screen (the open Duo, an iPad) docks the open message: beside the list or below it.
// - Sidebar: the drawer's density, a view's badge (unread, total or both), the folder icons
//   (colourful or theme; `folderIconStyle`) and an account group's row.
// - Message list: list density, preview lines and rows on two lines or one (rowHeight,
//   MessageRow.jsx), density and preview lines sharing one
//   sample drawn with the list's own row face (MessageRow.jsx RowFace) over sample messages, at
//   the chosen text size.
// - Reading: conversations, their order, signatures and the viewer toolbar's buttons.
// - Date & time: date and time formats; a custom pattern is written as typing pauses.
// - Quick actions: desktop's presets, action list and add row for the viewer's bar
//   (QuickActions.jsx).
// Language is its own page (settings/Language.jsx), as it is a tab of General on desktop.
import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { APP_ICONS } from '../../utils/appIconImages';
import { AppearanceView, validAppearanceSection } from '../../components/settings/views/AppearanceView';
import { ColorSchemeView } from '../../components/settings/views/ColorSchemeView';
import { AppIconView } from '../../components/settings/views/AppIconView';
import { TextSettingsView } from '../../components/settings/views/TextSettingsView';
import { WorkspaceView } from '../../components/settings/views/WorkspaceView';
import { FIRST_REPLY, SAMPLE_DATE, SampleConversationView } from '../../components/settings/views/PreviewViews';
import { DateTimeView, ReadingView } from '../../components/settings/views/ReadingDateViews';
import { getEmailColors } from '../../utils/mailChrome';
import { applyCustomPalette, normalizeCustomPalette } from '../../utils/customPalette';
import { useMobileStore } from '../store.js';
import { useT } from '../i18n.js';
import { setAppIcon } from '../transport.js';
import { APP_ICON_NAMES, normalizeAppIcon } from '../appIcon.js';
import { APP_FONTS, PALETTES, TEXT_SCALES, THEMES, fontStack, rowHeight, viewerTheme } from '../prefs.js';
import { RowFace } from '../MessageRow.jsx';
import QuickActions from './QuickActions.jsx';
import { MobileViewEnv, SaveFailed, useSavePrefs } from './MobileViewEnv.jsx';

const iosPreviews = import.meta.glob('../ios-icons/*.png', { eager: true, import: 'default' });
// iPadOS can request desktop sites with a Macintosh user agent.
const isIOS = typeof navigator !== 'undefined' && (/iPhone|iPad|iPod/.test(navigator.userAgent)
  || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1));
const ICONS = isIOS
  ? Object.fromEntries(APP_ICON_NAMES.map(name => [name, iosPreviews[`../ios-icons/${name}.png`]]))
  : APP_ICONS;
const LIGHT_QUERY = '(prefers-color-scheme: light)';

function subscribeSystem(onChange) {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {};
  const query = window.matchMedia(LIGHT_QUERY);
  query.addEventListener?.('change', onChange);
  return () => query.removeEventListener?.('change', onChange);
}
const systemLight = () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(LIGHT_QUERY).matches;

/** Whether the system shows light now, following it live. */
function useSystemLight() {
  return useSyncExternalStore(subscribeSystem, systemLight, () => false);
}

/** How long the Custom palette waits after the last change (a colour well drags) before it is saved. */
const CUSTOM_SAVE_MS = 300;

function ColorScheme({ save }) {
  const prefs = useMobileStore((s) => s.prefs);
  const light = useSystemLight();
  const effectiveTheme = viewerTheme(light, prefs);
  const palette = PALETTES.includes(prefs.palette) ? prefs.palette : 'blue';
  // The editor draws from this at once; the engine gets it once the changes pause.
  const [custom, setCustom] = useState(() => normalizeCustomPalette(prefs.customPalette));
  // The colours not written yet, and the latest writer: leaving the page writes them (as DateTime does).
  const timer = useRef(null);
  const pending = useRef(null);
  const saveRef = useRef(save);
  saveRef.current = save;
  const flush = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = null;
    const value = pending.current;
    if (!value) return;
    pending.current = null;
    saveRef.current({ customPalette: value });
  }, []);
  useEffect(() => { if (!pending.current) setCustom(normalizeCustomPalette(prefs.customPalette)); }, [prefs.customPalette]);
  useEffect(() => flush, [flush]);
  const changeCustom = (mode, entry) => {
    const next = normalizeCustomPalette({ ...custom, [mode]: entry });
    setCustom(next);
    applyCustomPalette(next);
    pending.current = next;
    clearTimeout(timer.current);
    timer.current = setTimeout(flush, CUSTOM_SAVE_MS);
  };
  return (
    <ColorSchemeView themes={THEMES} theme={prefs.theme} systemTheme={light ? 'light' : 'dark'} onTheme={(theme) => save({ theme })}
      palettes={PALETTES} palette={palette} onPalette={(next) => save({ palette: next })}
      appIcon={<AppIcon />}
      emailViewerTheme={prefs.emailViewerTheme} onEmailViewerTheme={(emailViewerTheme) => save({ emailViewerTheme })}
      emailPreview={{ effectiveTheme, colors: getEmailColors(effectiveTheme, palette) }}
      custom={{ value: custom, onChange: changeCustom }} />
  );
}

/**
 * The home screen icon: the shell switches it first, then `appIcon` is stored. iOS answers only
 * after its own notice is dismissed, so the tapped icon is ticked from the tap on (`chosen`), and
 * the stored one again if the switch fails.
 */
function AppIcon() {
  const stored = useMobileStore((s) => normalizeAppIcon(s.prefs.appIcon));
  const [chosen, setChosen] = useState(null);
  const [error, setError] = useState(false);
  const selected = chosen ?? stored;
  const choose = async (icon) => {
    if (chosen !== null || icon === selected) return;
    setChosen(icon);
    setError(false);
    try {
      await setAppIcon(icon);
      if (!(await useMobileStore.getState().setPrefs({ appIcon: icon }))) setError(true);
    } catch {
      setError(true);
    } finally {
      setChosen(null);
    }
  };
  return <AppIconView icons={ICONS} selected={selected} pending={chosen !== null} error={error} onChoose={choose} />;
}

function Text({ save }) {
  const prefs = useMobileStore((s) => s.prefs);
  return (
    <TextSettingsView textScale={prefs.textScale} onTextScale={(textScale) => save({ textScale })} scales={TEXT_SCALES}
      fontOptions={{ fonts: APP_FONTS, fontStack, value: prefs.appFont, onChange: (appFont) => save({ appFont }) }} />
  );
}

/** The rows a phone has on each layout tab: desktop's lists less the ones for a window and its sidebar. */
const WINDOW_PHONE_ROWS = ['viewStyle', 'layoutMode'];
const SIDEBAR_PHONE_ROWS = ['sidebarFolders', 'sidebarDensity', 'viewCountMode', 'folderIconStyle', 'sidebarGroupStyle'];
const LIST_PHONE_ROWS = ['listDensity', 'listPreviewLines', 'emailListStyle', 'accountRowMarks'];
/** Desktop's account marks less the sidebar light, which follows a pointer the phone has not got. */
const PHONE_ACCOUNT_MARKS = ['tint', 'bar'];

/** A folder's own colour is picked by holding it in the drawer, not by a right click. */
const LAYOUT_HINTS = { 'folderIconStyle.colorful': 'mobile.drawer.folderIconsColorfulHint' };

/** The list's sample: two rows as the list draws them, at `density` and `previewLines`. */
function ListSample({ density, previewLines, singleLine }) {
  const t = useT();
  const stored = useMobileStore((s) => s.prefs);
  const prefs = { ...stored, listDensity: density, listPreviewLines: previewLines, emailListStyle: singleLine ? 'default' : 'compact' };
  const rows = [
    { uid: 1, fromName: 'Nell Okafor', subject: t('settings.preview.subject'), dateMs: SAMPLE_DATE.getTime(), snippet: t('listPreview.sample'), seen: false },
    { uid: 2, fromName: 'Priya Raines', subject: t('preview.row4.subject'), dateMs: FIRST_REPLY.getTime(), snippet: t('listPreview.sample'), seen: true },
  ];
  return (
    <div className="mv-list-sample">
      {rows.map((row) => (
        <div key={row.uid} className="mv-row-slot" style={{ height: `${rowHeight(prefs)}px` }}>
          <RowFace row={row} prefs={prefs} as="div" />
        </div>
      ))}
    </div>
  );
}

/** Desktop's folder modes the drawer draws (FolderDrawer.jsx, FolderTabs.jsx). */
const PHONE_FOLDER_MODES = ['shared', 'pinned', 'tabs'];

function Layout({ save, rows }) {
  const prefs = useMobileStore((s) => s.prefs);
  return <WorkspaceView values={prefs} rows={rows} hintKeys={LAYOUT_HINTS} folderModes={PHONE_FOLDER_MODES} accountMarks={PHONE_ACCOUNT_MARKS} onChange={(key, value) => save({ [key]: value })}
    preview={{ chatSample: <SampleConversationView compact />, listSample: (sample) => <ListSample {...sample} /> }} />;
}

/** Reading less the row highlight, which follows a pointer the phone has not got. */
const READING_ROWS = ['threadMode', 'threadSortOrder', 'signatureDisplay', 'actionButtonDisplay'];

function Reading({ save }) {
  const prefs = useMobileStore((s) => s.prefs);
  return <ReadingView values={prefs} rows={READING_ROWS} onChange={(key, value) => save({ [key]: value })} />;
}

/** A custom pattern is written once typing pauses, not on every key. */
const TYPING_PAUSE_MS = 500;

function DateTime({ save }) {
  const prefs = useMobileStore((s) => s.prefs);
  const [draft, setDraft] = useState(null);
  const timer = useRef(null);
  // The typed pattern not written yet, and the latest writer: leaving the page writes it.
  const pending = useRef(null);
  const saveRef = useRef(save);
  saveRef.current = save;
  const flush = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = null;
    const value = pending.current;
    if (value === null) return;
    pending.current = null;
    // Only the draft this write carried gives way to the stored value; a newer one stays.
    Promise.resolve(saveRef.current({ customDateFormat: value })).finally(() => setDraft((d) => (d === value ? null : d)));
  }, []);
  useEffect(() => flush, [flush]);
  const onChange = (key, value) => {
    if (key !== 'customDateFormat') return save({ [key]: value });
    setDraft(value);
    pending.current = value;
    clearTimeout(timer.current);
    timer.current = setTimeout(flush, TYPING_PAUSE_MS);
    return undefined;
  };
  const values = draft === null ? prefs : { ...prefs, customDateFormat: draft };
  return <DateTimeView values={values} onChange={onChange} systemLanguage={typeof navigator !== 'undefined' ? navigator.language : ''} />;
}

/** `section`: the section to open on (a search result's); `onSectionChange` follows the tabs. */
export default function Appearance({ section: wanted = 'colors', onSectionChange }) {
  const [section, setSection] = useState(() => validAppearanceSection(wanted));
  useEffect(() => setSection(validAppearanceSection(wanted)), [wanted]);
  const [save, failed] = useSavePrefs();
  return (
    <MobileViewEnv>
      <AppearanceView section={section} onSectionChange={(value) => { setSection(value); onSectionChange?.(value); }}>
        {section === 'colors' && <ColorScheme save={save} />}
        {section === 'text' && <Text save={save} />}
        {section === 'window' && <Layout save={save} rows={WINDOW_PHONE_ROWS} />}
        {section === 'sidebar' && <Layout save={save} rows={SIDEBAR_PHONE_ROWS} />}
        {section === 'message-list' && <Layout save={save} rows={LIST_PHONE_ROWS} />}
        {section === 'reading' && <Reading save={save} />}
        {section === 'date-time' && <DateTime save={save} />}
        {section === 'quick-actions' && <QuickActions />}
        <SaveFailed failed={failed} />
      </AppearanceView>
    </MobileViewEnv>
  );
}
