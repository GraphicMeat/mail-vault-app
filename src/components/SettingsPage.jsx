import { SettingsDrilldown, destinationDepth } from './ui/SettingsDrilldown';
import { FeaturePicker, usePhone } from './ui/SettingsPickers';
import React, { useState, useEffect, useId, useRef } from 'react';
import { useAccountStore } from '../stores/accountStore';
import { useSettingsStore } from '../stores/settingsStore';
import { Dialog } from './ui/Dialog';
import { Z } from './ui/layers';
import { Button } from './ui/Button';
import { SettingsNavIcon } from './ui/SettingsNavIcon';
import { X, Minus, Settings, ChevronLeft, ChevronRight, Search, Maximize2 } from 'lucide-react';
import {
  allTabs, settingsHosts, settingSearchGroups, settingsSections, footerTabs, tabsById, hostOf,
  searchPages, mobileSearchPages, searchSettings, settingText, landOnSetting,
  regularSections, regularFooterTabs, isAdvancedPage, isAdvancedResult, needsAdvanced, REGULAR_SECTIONS, MOBILE_PAGES, onPhone,
  desktopMoreTab, desktopMoreFeatures, phoneSections, phoneFooter,
} from './settings/settingsManifest';
import { DesktopMoreView, DesktopNoticeView } from './settings/views/DesktopNoticeView';
import { AdvancedPeekBanner, AdvancedTag, AdvancedToggle, MoreInAdvanced } from './settings/views/RegularViews';
import { RegularAppearance, RegularBackup, RegularMail } from './settings/regular/RegularSettings';
import { DesktopViewEnv } from './settings/DesktopViewEnv';
import { GeneralSettings } from './settings/GeneralSettings';
import { AppearanceSettings } from './settings/AppearanceSettings';
import { validAppearanceSection } from './settings/views/AppearanceView';
import { AccountSettings } from './settings/AccountSettings';
import { AccountTransfer } from './settings/AccountTransfer';
import { TemplateSettings } from './settings/TemplateSettings';
import { StorageSettings } from './settings/StorageSettings';
import { DeletedEmailsSettings } from './settings/DeletedEmailsSettings';
import DataUsageSettings from './settings/DataUsageSettings';
import { SecuritySettings } from './settings/SecuritySettings';
import { LogsSettings } from './settings/LogsSettings';
import { HelpSettings } from './settings/HelpSettings';
import BackupSettings from './settings/BackupSettings';
import MigrationSettings from './settings/MigrationSettings.jsx';
import { BillingSettings } from './settings/BillingSettings';
import { AISettings } from './settings/AISettings';
import { DaemonSettings } from './settings/DaemonSettings';
import { TimeCapsuleSettings } from './settings/TimeCapsuleSettings';
import { CleanupView } from './settings/CleanupSettings';
import { TrackerBlockingView } from './settings/TrackerBlockingView';
import { AiProvidersSettings } from './settings/AiProvidersSettings';
import { AutoTagSettings } from './settings/AutoTagSettings';
import { ViewsSettings } from './settings/ViewsSettings';
import { UnsubscribeSettings } from './settings/UnsubscribeSettings';
import { PortableSettings } from './settings/PortableSettings';
import { EncryptionSettings } from './settings/EncryptionSettings';
import { NetworkActivity } from './settings/NetworkActivity';
import { SettingsTabs } from './ui/SettingsTabs';
import { TimeCapsuleView } from './TimeCapsule';
import { useT } from '../i18n/index.js';
import { Private } from './privacy/Private';
import { useUnsavedStore } from '../stores/unsavedStore';
import { useUnsubscribeSendersStore } from '../stores/unsubscribeStore';
import { UnsavedChangesDialog } from './UnsavedChangesDialog';

// The navigation (pages, sections, hosts, search index) lives in settingsManifest.js, which the
// phone's Settings shell renders too. Re-exported here for the guard tests that import it.
export { allTabs, settingsHosts, settingSearchGroups };
// Tabs that show account pills and config sub-views
const accountPillTabIds = new Set(['cleanup', 'time-capsule']);
const sections = settingsSections;
const EXPERT_PAGES = new Set(['ai-providers', 'portable', 'diagnostics']);

// Language is a tab of Mail preferences (General) now; its old page id and Appearance's old
// `language` section both lead there.
const normalizeTab = tab => tab === 'general' ? 'appearance' : tab === 'language' ? 'mail-preferences' : tab === 'ai' ? 'cleanup'
  : settingsHosts[tab]?.pages.find(id => !import.meta.env.ARIA_PHONE || onPhone(MOBILE_PAGES[id])) || tab;

export function SettingsPage({ onClose, onAddAccount, onSetupPhone, onShowSettingsCode, onScanSettingsCode, onExportAccounts, onImportAccounts, onReportBug, onLessonAction, initialTab, initialAccountId, initialSection,
  initialPeek = false, initialSessionAdvanced = false, initialFromList = false, initialLabelKey = null, minimized = false, onMinimize, onDetach, onNavigationLabelChange }) {
  const t = useT();
  const accounts = useAccountStore(s => s.accounts);
  const activeAccountId = useAccountStore(s => s.activeAccountId);

  // Close on Escape — capture phase, and only while this is the top dialog, so
  // a confirmation opened inside Settings peels off first.
  const titleId = useId();
  // The Settings window has no native title bar: its heading and page header
  // move it, and the heading makes room for the macOS traffic lights
  // (window-frame.css). As a modal in the main window they move nothing.
  const [windowed] = useState(() => document.body.dataset.auxiliaryWindow === 'settings');
  const titlebar = windowed ? { 'data-tauri-drag-region': true } : {};

  // Regular (the default for a new install) or Advanced (every page): `settingsAdvanced`. A
  // destination Regular cannot show (a page only Advanced has, a section the Regular page leaves
  // out, an Advanced search result) opens as a peek: the full page under a banner, Advanced still
  // off, until another page is picked or Settings closes.
  const settingsAdvanced = useSettingsStore(s => s.settingsAdvanced);
  const setSettingsAdvanced = useSettingsStore(s => s.setSettingsAdvanced);
  // `initialSessionAdvanced`: a lesson's link to an Advanced page (lessonSettingsRequest). This
  // Settings session is Advanced, every page, under a line that says so; `settingsAdvanced` is
  // never written, so the next Settings opens in Regular. Someone in Advanced has nothing to switch.
  const [sessionAdvanced, setSessionAdvanced] = useState(() => !!initialSessionAdvanced && !settingsAdvanced);
  // The tier the menu, the switch and every peek decision follow.
  const tierAdvanced = settingsAdvanced || sessionAdvanced;

  // Preserve existing menu links while making Appearance a direct destination.
  const resolvedInitialTab = normalizeTab(initialTab);
  // Appearance's old `language` section is Mail preferences' Language tab; Regular has Language on
  // its Appearance page.
  const languageWanted = initialTab === 'language' || (initialTab === 'appearance' && initialSection === 'language');
  const knownInitialTab = allTabs.some(tab => tab.id === resolvedInitialTab) || (import.meta.env.ARIA_PHONE && resolvedInitialTab === desktopMoreTab.id) ? resolvedInitialTab : 'appearance';
  // An account's backup (the sidebar's backup status) opens on that account's schedule.
  const initialPageSection = initialSection || (knownInitialTab === 'backup' && initialAccountId ? 'schedule' : null);
  // `initialPeek`: a peek handed over by a Settings window it was detached from (an Advanced
  // setting on a section Regular shows, say).
  const [peek, setPeek] = useState(() => !tierAdvanced && !languageWanted && (initialPeek || needsAdvanced(knownInitialTab, initialPageSection)));
  const advanced = tierAdvanced || peek;
  const [activeTab, setActiveTab] = useState(languageWanted ? (tierAdvanced ? 'mail-preferences' : 'appearance') : knownInitialTab);
  const phone = usePhone();
  const [showIndex, setShowIndex] = useState(() => !(initialTab || initialSection || initialAccountId || initialLabelKey));
  const home = phone && showIndex;
  const [depth, setDepth] = useState(() => destinationDepth(knownInitialTab,
    languageWanted ? 'language' : initialPageSection || (initialAccountId && knownInitialTab === 'accounts' ? 'accounts' : null), advanced, hostOf[knownInitialTab]));
  // Where a link from outside the list of settings landed (compose's Upgrade opens Billing). On the
  // phone Back returns there, and from there closes Settings: the list was never on the way in.
  const [entry, setEntry] = useState(() => (showIndex || initialFromList ? null : { tab: activeTab, depth, peek }));
  // A window that takes Settings' place comes back to this page: whether the list led to it.
  const detour = open => open && (() => open({ fromList: !entry }));
  const [sectionTitle, setSectionTitle] = useState('');
  const lastRow = useRef(null);
  const backRef = useRef(null);
  const [query, setQuery] = useState('');
  const [appearanceSection, setAppearanceSection] = useState(resolvedInitialTab === 'appearance' && !languageWanted ? validAppearanceSection(initialSection) : 'colors');
  const [generalSubTab, setGeneralSubTab] = useState(languageWanted ? 'language' : resolvedInitialTab === 'mail-preferences' ? initialSection || 'behavior' : 'behavior');
  const [accountSection, setAccountSection] = useState(resolvedInitialTab === 'accounts' ? initialSection || 'profile' : 'profile');
  const [subView, setSubView] = useState(null); // null = feature view, 'config' = settings sub-view
  const [selectedFeatureAccountId, setSelectedFeatureAccountId] = useState(initialAccountId || activeAccountId || accounts[0]?.id);
  const [featureDetailActive, setFeatureDetailActive] = useState(false);
  const [backupSubTab, setBackupSubTab] = useState(resolvedInitialTab === 'backup' ? initialSection || null : null);
  const contentRef = useRef(null);
  // `initialLabelKey`: a lesson's link names its setting (lessonSettingsRequest). Opening on it is
  // a search result's landing, the same one: the effect below runs once on mount.
  const [searchNavigation, setSearchNavigation] = useState(initialLabelKey ? 1 : 0);
  // Unsubscribe's senders are kept while this session lives (another page, a
  // minimize) and asked for afresh by the next one.
  useEffect(() => () => useUnsubscribeSendersStore.getState().clear(), []);
  const searchTargetRef = useRef(initialLabelKey || null);

  // The chosen result disappears. Move keyboard focus into its destination,
  // rather than leaving the user on a detached search-result button. A
  // setting result then lands on the setting itself: scrolled to the middle,
  // briefly highlighted, focus on its control. Its section may render a beat
  // later, so watch the pane for a moment; not found, the page stays open.
  useEffect(() => {
    if (!searchNavigation) return;
    const root = contentRef.current;
    const panel = root?.querySelector('[role="tabpanel"]') || root;
    panel?.focus({ preventScroll: true });
    const labelKey = searchTargetRef.current;
    if (!root || !labelKey) return;
    return landOnSetting(root, settingText(t(labelKey)));
    // `t` follows the language; a language change is not a new search.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchNavigation]);

  // Reset subView when switching tabs. `nextPeek`: the page opens as a peek (see `peek`).
  useEffect(() => {
    if (!phone) return;
    if (!home) backRef.current?.focus({ preventScroll: true });
    else if (lastRow.current?.isConnected) lastRow.current.focus({ preventScroll: true });
    else navRef.current?.focus({ preventScroll: true });
  }, [phone, home, depth]);

  const switchTab = (tabId, nextPeek = false) => {
    setShowIndex(false);
    setDepth(0);
    setPeek(nextPeek);
    setSubView(null);
    setFeatureDetailActive(false);
    // Regular has Language on its Appearance page.
    if (tabId === 'language' && !tierAdvanced && !nextPeek) { setActiveTab('appearance'); return; }
    // Language became Appearance's last section; its old page id still leads there.
    if (tabId === 'language') setGeneralSubTab('language');
    setActiveTab(normalizeTab(tabId));
  };
  /// Every way off a page, or out of Settings, asks first when an editor on it
  /// holds unsaved changes.
  const leave = action => useUnsavedStore.getState().leave(action);
  // A destination Regular cannot show (Billing's feature list opens Cleanup, say) is a peek.
  const handleTabChange = tabId => leave(() => switchTab(tabId, !tierAdvanced && needsAdvanced(tabId)));
  const requestClose = () => leave(() => onClose?.());
  // On from a page's "more in Advanced" line or the peek's Keep: the page stays, now in full.
  const enableAdvanced = () => { setSettingsAdvanced(true); setPeek(false); setSessionAdvanced(false); };
  // Off on a page only Advanced has: the first Regular page, never an empty pane.
  const changeAdvanced = on => (on ? enableAdvanced() : leave(() => {
    setSettingsAdvanced(false);
    setSessionAdvanced(false);
    if (!home && isAdvancedPage(activeTab)) switchTab('appearance');
    else setPeek(false);
  }));
  // The switch is a search result too: choosing it puts focus on the switch, briefly highlighted.
  const navRef = useRef(null);
  const [toggleFound, setToggleFound] = useState(0);
  useEffect(() => {
    if (!toggleFound) return undefined;
    // The switch the window shows: the sidebar's, or the narrow header's while the sidebar is hidden.
    const rows = [...(navRef.current?.closest('.settings-window') ?? document).querySelectorAll('.settings-mode-toggle')];
    const row = rows.find(item => item.offsetParent !== null) ?? rows[0];
    row?.querySelector('[role="switch"]')?.focus({ preventScroll: true });
    row?.classList.add('settings-search-target');
    const timer = setTimeout(() => row?.classList.remove('settings-search-target'), 1600);
    return () => clearTimeout(timer);
  }, [toggleFound]);

  // A working Settings session owns its selected account, including while
  // minimized and the user switches mailboxes behind it. Only replace one
  // that is no longer available.
  useEffect(() => {
    setSelectedFeatureAccountId(current => accounts.some(account => account.id === current)
      ? current : accounts.find(account => account.id === initialAccountId)?.id || activeAccountId || accounts[0]?.id);
  }, [accounts, activeAccountId, initialAccountId]);

  // On the phone a page it does not have (the manifest's `desktopNotice` pages: Cleanup, Backup,
  // Time Capsule, Migration; and Portable, whose decision is a reason) is one notice.
  const desktopNotice = import.meta.env.ARIA_PHONE && typeof MOBILE_PAGES[activeTab] === 'string';
  const hasAccountPills = !desktopNotice && accountPillTabIds.has(activeTab);
  const hasConfigSubView = hasAccountPills;
  const currentTab = activeTab === desktopMoreTab.id ? desktopMoreTab : allTabs.find(t => t.id === activeTab);
  const host = hostOf[activeTab];
  // On the phone a host shows the pages the phone has; one left needs no tabs.
  const hostPages = host?.pages.filter(id => !import.meta.env.ARIA_PHONE || onPhone(MOBILE_PAGES[id])) || [];
  const pageTab = host || currentTab;
  const sectionKey = activeTab === 'appearance'
    ? { colors: 'settings.appearance.section.colors', text: 'settings.appearance.section.text', window: 'settings.appearance.section.window', sidebar: 'settings.appearance.section.sidebar', 'message-list': 'settings.appearance.section.messageList', reading: 'settings.appearance.section.reading', 'date-time': 'settings.appearance.section.dateTime', 'quick-actions': 'quickActions.title' }[appearanceSection]
    : activeTab === 'mail-preferences'
      ? { behavior: 'generalSettings.behavior', notifications: 'settings.notifications.notifications', shortcuts: 'shortcuts.keyboardShortcuts', fields: 'fields.section', language: 'settings.tab.language' }[generalSubTab]
      : activeTab === 'accounts'
        ? { profile: 'settings.accounts.sectionProfile', aliases: 'settings.accounts.sectionAliases', connection: 'settings.accounts.sectionConnection', advanced: 'settings.accounts.sectionAdvanced', groups: 'settings.groups.tabGroups' }[accountSection]
        : host && host.labelKey !== currentTab.labelKey ? currentTab.labelKey : null;
  // Regular names Mail preferences "Mail", and its curated pages have no sections to name.
  const pageLabelKey = !advanced && activeTab === 'mail-preferences' ? 'settings.mode.mail' : pageTab?.labelKey;
  const navigationLabel = subView === 'config'
    ? t('settingsPage.tabSettings', { tab: currentTab ? t(currentTab.labelKey) : '' })
    : [pageLabelKey && t(pageLabelKey), advanced && sectionKey && t(sectionKey)].filter(Boolean).join(' · ');
  useEffect(() => { onNavigationLabelChange?.(navigationLabel); }, [navigationLabel, onNavigationLabelChange]);
  const results = query.trim() ? searchSettings(t, query, import.meta.env.ARIA_PHONE ? mobileSearchPages : searchPages) : [];
  const openResult = page => {
    if (page.labelKey === 'settings.mode.showAdvanced') {
      setQuery('');
      setToggleFound(value => value + 1);
      return;
    }
    lastRow.current = null;
    openPage(page, !tierAdvanced && isAdvancedResult(page));
  };
  const openPage = (page, nextPeek) => leave(() => {
    if (page.id === 'appearance' && page.section) setAppearanceSection(page.section);
    if (page.id === 'mail-preferences' && page.section) setGeneralSubTab(page.section);
    if (page.id === 'accounts' && page.section) setAccountSection(page.section);
    if (page.id === 'backup' && page.section) setBackupSubTab(page.section);
    switchTab(page.id, nextPeek);
    setDepth(destinationDepth(page.id, page.section, tierAdvanced || nextPeek, hostOf[page.id]));
    // Cleanup and Time Capsule keep their settings behind the page's own
    // "Settings" sub-view (see subView above) — handleTabChange just reset it.
    if (accountPillTabIds.has(page.id) && page.section === 'config') setSubView('config');
    // Page results have no keywords: they open the page, nothing to land on.
    searchTargetRef.current = page.keywords ? page.labelKey : null;
    setQuery('');
    setSearchNavigation(value => value + 1);
  });
  const renderSearchField = () => (
    <div className="settings-search">
      <Search size={15} aria-hidden="true" />
      <input value={query} onChange={event => setQuery(event.target.value)}
        aria-label={t('settings.navigation.searchSetting')} placeholder={t('settings.navigation.searchSetting')} />
      {query && <Button variant="ghost" icon size="xs" onClick={() => setQuery('')}
        aria-label={t('common.clear')}><X size={14} /></Button>}
    </div>
  );
  // Drawn twice (the sidebar, and the narrow window's search): `scope` keeps each tag's id its own.
  const renderResults = scope => (
    <>
      <p className="settings-nav-heading" role="status">{t('settings.navigation.results', { count: results.length })}</p>
      {results.map(page => (
        <button key={`${page.id}-${page.section || ''}-${page.labelKey}`} type="button" className="settings-nav-item settings-search-result"
          aria-describedby={!tierAdvanced && isAdvancedResult(page) ? `${titleId}-${scope}-adv-${page.id}-${page.section || ''}-${page.labelKey}` : undefined}
          onClick={() => openResult(page)}>
          <SettingsNavIcon id={page.id} icon={page.icon} />
          <span className="settings-search-result-copy"><span>{t(page.labelKey)}</span>
            {page.section && <small>{t(tabsById[page.id].labelKey)}{page.sectionKey && ` · ${t(page.sectionKey)}`}</small>}
          </span>
          {!tierAdvanced && isAdvancedResult(page) && <AdvancedTag id={`${titleId}-${scope}-adv-${page.id}-${page.section || ''}-${page.labelKey}`} />}
        </button>
      ))}
      {results.length === 0 && <p className="px-3 py-2 text-sm text-mail-text-muted">{t('settings.navigation.searchHint')}</p>}
    </>
  );

  // An Advanced page's tag describes its item rather than joining its name.
  // Only the expert pages: on nearly every page it meant nothing.
  const tagged = tab => tierAdvanced && EXPERT_PAGES.has(tab.id);
  const renderNavItem = tab => {
    const tagId = titleId + '-adv-' + tab.id;
    return (
        <button
          key={tab.id}
          onClick={event => { lastRow.current = event.currentTarget; handleTabChange(tab.id); }}
          aria-current={!phone && (host?.id || activeTab) === tab.id ? 'page' : undefined}
          aria-describedby={tagged(tab) ? tagId : undefined}
          className="settings-nav-item"
        >
          <SettingsNavIcon id={tab.id} icon={tab.icon} />
          <span className="settings-nav-label text-sm font-medium">{t(tab.labelKey)}</span>
          {tagged(tab) && <AdvancedTag id={tagId} />}
          {phone && <ChevronRight size={17} aria-hidden="true" />}
        </button>
    );
  };
  const renderOption = tab => <option key={tab.id} value={tab.id}>{t(tab.labelKey)}</option>;
  const tierSections = tierAdvanced ? sections : regularSections;
  const tierFooter = tierAdvanced ? footerTabs : regularFooterTabs;
  const navSections = import.meta.env.ARIA_PHONE ? phoneSections(tierSections) : tierSections;
  const navFooter = import.meta.env.ARIA_PHONE ? phoneFooter(tierFooter) : tierFooter;
  // A peek is at a page the narrow window's picker does not list: listed while it is open (not
  // pickable), so picking any listed page, the first one too, leaves it.
  const pickedPage = host?.id || activeTab;
  const pickerLists = [...navSections.flatMap(section => section.tabs), ...navFooter].some(tab => tab.id === pickedPage);

  const pageContent = (
    <>
      {activeTab === 'cleanup' && (
        subView === 'config'
          ? <AISettings />
          : <CleanupView active={!minimized} accountId={selectedFeatureAccountId} onDetailChange={setFeatureDetailActive} onUpgrade={() => handleTabChange('billing')} />
      )}

      {activeTab === 'time-capsule' && (
        subView === 'config'
          ? <TimeCapsuleSettings />
          : <TimeCapsuleView accountId={selectedFeatureAccountId} onDetailChange={setFeatureDetailActive} onUpgrade={() => handleTabChange('billing')} />
      )}

      {activeTab === 'tracking' && (
        <TrackerBlockingView onUpgrade={() => handleTabChange('billing')} />
      )}

      {activeTab === 'appearance' && (
        <AppearanceSettings initialSection={appearanceSection} onSectionChange={setAppearanceSection} />
      )}

      {activeTab === 'mail-preferences' && (
        <GeneralSettings active={!minimized} initialSubTab={generalSubTab} onSubTabChange={setGeneralSubTab} accounts={accounts} />
      )}

      {activeTab === 'accounts' && (
        <AccountSettings accounts={accounts} onUpgrade={() => handleTabChange('billing')} onAddAccount={detour(onAddAccount)} initialAccountId={initialAccountId}
          initialSection={accountSection} onSectionChange={setAccountSection} />
      )}

      {activeTab === 'devices' && (
        <AccountTransfer page accounts={accounts} onSetupPhone={detour(onSetupPhone)} onShowSettingsCode={detour(onShowSettingsCode)} onScanSettingsCode={detour(onScanSettingsCode)}
          onExportAccounts={detour(onExportAccounts)} onImportAccounts={detour(onImportAccounts)} />
      )}

      {activeTab === 'templates' && (
        <TemplateSettings />
      )}

      {activeTab === 'ai-providers' && (
        <AiProvidersSettings />
      )}

      {activeTab === 'auto-tags' && (
        <AutoTagSettings />
      )}

      {activeTab === 'views' && (
        <ViewsSettings onUpgrade={() => handleTabChange('billing')} />
      )}

      {activeTab === 'unsubscribe' && (
        <UnsubscribeSettings onMinimize={onMinimize} />
      )}

      {activeTab === 'storage' && (<>
        <StorageSettings accounts={accounts} onUpgrade={() => handleTabChange('billing')} deletedEmails={<DeletedEmailsSettings />} />
      </>)}

      {activeTab === 'data-usage' && (
        <DataUsageSettings initialAccountId={initialAccountId} />
      )}

      {activeTab === 'portable' && (
        <PortableSettings onUpgrade={() => handleTabChange('billing')} />
      )}

      {activeTab === 'backup' && (
        <BackupSettings initialAccountId={initialAccountId} initialSubTab={backupSubTab} onSubTabChange={setBackupSubTab}
          onUpgrade={() => handleTabChange('billing')} />
      )}

      {activeTab === 'migration' && (
        <MigrationSettings onUpgrade={() => handleTabChange('billing')} />
      )}

      {activeTab === 'daemon' && (
        <DaemonSettings initialSection={resolvedInitialTab === 'daemon' ? initialSection : null} />
      )}

      {activeTab === 'billing' && (
        <BillingSettings onNavigate={(id, section) => (section ? openPage({ id, section }, !tierAdvanced && needsAdvanced(id, section)) : handleTabChange(id))} onReportBug={onReportBug} />
      )}

      {activeTab === 'security' && (
        <SecuritySettings />
      )}

      {activeTab === 'encryption' && (
        <EncryptionSettings />
      )}

      {activeTab === 'network-activity' && (
        <NetworkActivity />
      )}

      {activeTab === 'logs' && (
        <LogsSettings />
      )}

      {activeTab === 'help' && (
        <HelpSettings onClose={requestClose} onReportBug={onReportBug} onLessonAction={onLessonAction} />
      )}
    </>
  );

  // Regular's curated pages; Billing and Help are the same in both tiers.
  const regularContent = advanced ? null
    : activeTab === 'appearance' ? <RegularAppearance onEnableAdvanced={enableAdvanced} />
    : activeTab === 'mail-preferences' ? <RegularMail onEnableAdvanced={enableAdvanced} />
    : activeTab === 'backup' ? <RegularBackup onEnableAdvanced={enableAdvanced} onUpgrade={() => handleTabChange('billing')} />
    : activeTab === 'accounts' && !phone ? (
      <AccountSettings accounts={accounts} onUpgrade={() => handleTabChange('billing')} onAddAccount={detour(onAddAccount)} initialAccountId={initialAccountId}
        initialSection={accountSection} onSectionChange={setAccountSection} sections={REGULAR_SECTIONS.accounts}
        footer={<MoreInAdvanced pageId="accounts" onEnable={enableAdvanced} />} />
    ) : null;

  const inConfig = hasConfigSubView && subView === 'config';
  const atEntry = !!entry && !inConfig && depth === entry.depth
    && (hostOf[activeTab]?.id || activeTab) === (hostOf[entry.tab]?.id || entry.tab);
  const backButton = !home && (phone || (hasConfigSubView && subView === 'config')) && (
    <Button ref={backRef} variant="ghost" icon size="sm"
      onClick={() => {
        // The levels share one scroller: start the level above at its top, as push does. A long
        // page's offset left on a short one drew it blank in WebKit until the next scroll.
        if (phone && atEntry) requestClose();
        else if (phone && depth) leave(() => {
          if (contentRef.current) contentRef.current.scrollTop = 0;
          setDepth(depth - 1);
        });
        else if (hasConfigSubView && subView === 'config') setSubView(null);
        else if (entry) leave(() => { switchTab(entry.tab, entry.peek); setDepth(entry.depth); });
        else leave(() => { setShowIndex(true); setPeek(false); });
      }}
      aria-label={t('common.back')} data-fold-slot="rail-bottom-2" data-nav-back=""
    >
      <ChevronLeft size={18} className="text-mail-text-muted" />
    </Button>
  );
  const closeButton = (
    <Button variant="ghost" icon size="md"
      aria-label={t('common.close')} title={t('common.close')} data-fold-slot="rail-bottom" data-nav-back={home ? '' : undefined} onClick={requestClose}
    >
      <X size={20} className="text-mail-text-muted" />
    </Button>
  );

  return (
    <Dialog
      open={!minimized}
      keepMounted
      onClose={requestClose}
      size="custom"
      z={Z.settings}
      data-testid="settings-page"
      aria-labelledby={titleId}
      className="p-4"
      panelClassName={phone ? 'settings-window settings-phone' : 'settings-window'}
    >
      <DesktopViewEnv>
        {/* Sidebar */}
        <div className="settings-sidebar" data-home={home || undefined}>
          <div {...titlebar} data-window-titlebar={windowed || undefined} data-window-corner={windowed ? undefined : true} className="settings-sidebar-heading">
            <h2 id={titleId} className="text-lg font-semibold text-mail-text">{t('settingsPage.settings')}</h2>
            {home && closeButton}
          </div>
          <nav ref={navRef} tabIndex={phone ? -1 : undefined} className="settings-navigation" aria-label={t('settingsPage.settings')}>
            {renderSearchField()}
            {phone && <AdvancedToggle on={tierAdvanced} onChange={changeAdvanced} hint={false} />}
            <div className="settings-nav-pages">
            {query.trim() ? renderResults('nav') : navSections.map((section) => (
              <React.Fragment key={section.labelKey}>
                <p className="settings-nav-heading">{t(section.labelKey)}</p>
                {phone ? <div className="settings-row-group">{section.tabs.map(renderNavItem)}</div> : section.tabs.map(renderNavItem)}
              </React.Fragment>
            ))}
            {/* Billing, Diagnostics and Help close the list and scroll with it: pinned below, they
                took a third of a phone's screen. */}
            {(!phone || !query.trim()) && <div className="settings-nav-footer">{navFooter.map(renderNavItem)}</div>}
            </div>
            {!phone && <AdvancedToggle on={tierAdvanced} onChange={changeAdvanced} hint={!tierAdvanced} />}
          </nav>
        </div>

        {/* Content */}
        {!home && <div className="flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden">
          {/* Header */}
          <div {...titlebar} data-window-corner={windowed ? undefined : true} className="settings-header">
            <div className="settings-header-context flex items-center gap-3 min-w-0">
              {backButton}
              <div className="settings-header-title min-w-0"><h3 className="text-lg font-semibold text-mail-text truncate">
                {hasConfigSubView && subView === 'config'
                  ? t('settingsPage.tabSettings', { tab: currentTab ? t(currentTab.labelKey) : '' })
                  : phone && depth && sectionTitle ? sectionTitle : (pageLabelKey ? t(pageLabelKey) : '')}
              </h3>
              {advanced && currentTab?.descriptionKey && <p className="settings-page-description">{t(currentTab.descriptionKey)}</p>}
              </div>
              {!phone && <div className="settings-mobile-navigation">
                <label className="sr-only" htmlFor={`${titleId}-page`}>{t('settingsPage.settings')}</label>
                <select id={`${titleId}-page`} value={pickedPage} onChange={event => handleTabChange(event.target.value)}>
                  {!pickerLists && pageTab && <option value={pickedPage} disabled>{t(pageTab.labelKey)}</option>}
                  {navSections.map(section => <optgroup key={section.labelKey} label={t(section.labelKey)}>
                    {section.tabs.map(renderOption)}
                  </optgroup>)}
                  {navFooter.map(renderOption)}
                </select>
                {/* The sidebar's switch is hidden with the sidebar in a narrow window. */}
                <AdvancedToggle on={tierAdvanced} onChange={changeAdvanced} hint={false} />
              </div>}
            </div>
            <div className="flex items-center gap-2">
              {hasConfigSubView && subView !== 'config' && (
                <Button variant="secondary" size="sm"
                  onClick={() => setSubView('config')}
                  title={t('settingsPage.settings')}
                >
                  <Settings size={18} className="text-mail-text-muted" />
                  <span>{t('settingsPage.settings')}</span>
                </Button>
              )}
              {!phone && onMinimize && <Button variant="ghost" icon size="md"
                aria-label={t('settingsPage.minimize')} title={t('settingsPage.minimize')} onClick={onMinimize}>
                <Minus size={20} aria-hidden="true" />
              </Button>}
              {!phone && onDetach && <Button variant="ghost" icon size="md" data-testid="settings-detach"
                aria-label={t('settingsPage.detach')} title={t('settingsPage.detach')}
                // The detached window starts fresh: edits here would not follow.
                onClick={() => leave(() => onDetach({ tab: activeTab, accountId: selectedFeatureAccountId,
                  section: activeTab === 'appearance' ? appearanceSection : activeTab === 'mail-preferences' ? generalSubTab : activeTab === 'accounts' ? accountSection : null,
                  peek: peek && !tierAdvanced, ...(sessionAdvanced && !settingsAdvanced ? { sessionAdvanced: true } : {}) }))}>
                <Maximize2 size={18} aria-hidden="true" />
              </Button>}
              {closeButton}
            </div>
          </div>

          {!phone && <div className="settings-mobile-search">
            {renderSearchField()}
            {query.trim() && <div className="settings-mobile-search-results">{renderResults('narrow')}</div>}
          </div>}

          {/* Account pills for feature tabs */}
          {hasAccountPills && subView !== 'config' && !featureDetailActive && accounts.length > 1 && (
            <FeaturePicker onSelect={setSelectedFeatureAccountId}
              label={<Private kind="email">{accounts.find(account => account.id === selectedFeatureAccountId)?.email || t('sidebar.switchAccount')}</Private>}>
              {select => (
                <div role="group" aria-label={t('settings.accounts.accounts')} className="settings-account-filter">
                  {accounts.map(acc => (
                    <button
                      key={acc.id}
                      onClick={() => select(acc.id)}
                      aria-pressed={selectedFeatureAccountId === acc.id}
                      className={`px-3 py-1.5 text-xs rounded-full border transition-colors whitespace-nowrap shrink-0 ${
                        selectedFeatureAccountId === acc.id
                          ? 'bg-mail-accent-fill text-white border-mail-accent'
                          : 'border-mail-border text-mail-text-muted hover:border-mail-accent hover:text-mail-text'
                      }`}
                    >
                      <Private kind="email">{acc.email}</Private>
                    </button>
                  ))}
                </div>
              )}
            </FeaturePicker>
          )}

          {/* Settings may open before the saved tier is read: once Advanced, never a banner. */}
          {peek && !tierAdvanced && <AdvancedPeekBanner onKeep={enableAdvanced} />}
          {/* Advanced for this visit only (a lesson's link): said at the top, Keep makes it stay. */}
          {sessionAdvanced && !settingsAdvanced && activeTab !== 'billing' && <AdvancedPeekBanner onKeep={enableAdvanced} messageKey="settings.mode.sessionBanner" />}

          {/* Content Area */}
          <div key={`${host?.id || activeTab}-${subView || 'main'}-${advanced ? 'full' : 'regular'}`} ref={contentRef} tabIndex={-1} data-testid="settings-content" data-page={activeTab} className={`settings-content flex-1 min-h-0 min-w-0 ${activeTab === 'accounts' || (hasAccountPills && subView !== 'config') ? 'overflow-hidden' : 'overflow-y-auto'}`}>
            <SettingsDrilldown.Provider value={phone ? { depth, level: 0, setSectionTitle, push: () => {
              if (contentRef.current) contentRef.current.scrollTop = 0;
              setDepth(d => d + 1);
            }, toTop: () => {
              if (contentRef.current) contentRef.current.scrollTop = 0;
              setDepth(0);
              // The page a link opened may be the one that is gone: Back leads to the index now.
              setEntry(null);
            } } : null}>
            {desktopNotice ? <DesktopNoticeView feature={t(currentTab.labelKey)} icon={currentTab.icon} />
              : activeTab === desktopMoreTab.id ? <DesktopMoreView title={t(desktopMoreTab.labelKey)} features={desktopMoreFeatures} />
              : regularContent || (hostPages.length > 1 ? (
              <SettingsTabs tabs={hostPages.map(id => ({ id, label: t(tabsById[id].labelKey) }))} value={activeTab}
                onChange={id => phone ? setActiveTab(id) : leave(() => switchTab(id, peek))} label={t(host.labelKey)}>{pageContent}</SettingsTabs>
            ) : pageContent)}
            </SettingsDrilldown.Provider>
          </div>
        </div>}
        <UnsavedChangesDialog />
      </DesktopViewEnv>
    </Dialog>
  );
}
