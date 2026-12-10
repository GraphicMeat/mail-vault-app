// The settings screen: a full-screen layer opened from the folder drawer's footer, laid out as
// desktop's Settings is and drawn with desktop's components (src/components/settings): its
// navigation comes from the shared manifest (settingsManifest.js), less the pages a phone has no
// use for or whose feature the phone engine lacks (MOBILE_PAGES says which and why).
//
// - The first screen is desktop's sidebar: the setting search, the section headings and their
//   pages, Billing, Diagnostics and Help pinned under them (Billing always, where desktop has it),
//   each group one desktop settings card (SettingsCard) with its heading and rows, as every page's
//   settings are, each row's glyph on its colour tile (SettingsNavIcon, as desktop's sidebar).
//   There is no Premium row: Premium lives in Billing, the same component the paywall shows.
// - A page opens under desktop's page header (title, description) with Back. A host (Storage,
//   Privacy & security, Diagnostics) shows its pages as desktop's tabs; Appearance and Mail
//   preferences show their sections the same way.
// - Search finds the pages and settings the phone has and lands on the setting, as on desktop.
// - Every page is desktop's view over the phone's preferences and engine (settings/*.jsx):
//   Appearance, Mail preferences (Behavior, Notifications, Fields), Accounts, Templates, Views,
//   Auto Tags, AI providers, Unsubscribe, Storage (Storage with the offline window and the search index; Data usage),
//   Privacy & security (Security, Tracking, Encryption, Network Activity), Billing, Diagnostics
//   (unfinished server actions, Logs) and Help. Accounts' "Move to another computer" Export opens
//   the phone's export page (settings/Transfer.jsx), and its Add account hands over to the phone's
//   own sign-in flow (`onAddAccount`). Views (settings/Views.jsx) opens on a new view when the
//   drawer's + asked (`newView`), and its editor's unsaved edits are asked about before the
//   header's Back leaves the page.
// - Cleanup, Backup, Time Capsule and Migration sit in desktop's place with desktop's icon and
//   name, and open one notice: the feature is in MailVault on desktop (DesktopNoticeView).
// - Regular (a new install's default, settingsTier.js): the first screen lists Appearance, Mail,
//   Accounts, Premium and Help, each Regular page its everyday controls (settings/Regular.jsx),
//   then the "Show advanced settings" switch. Advanced is all of the above, with an Advanced tag on
//   the pages only it has. Search finds every setting either way; an Advanced result opens in
//   Regular as a peek, the full page under a banner, until the first screen or another page.
// - A split screen (the open Duo, an iPad: layout.js SPLIT_QUERY) shows the first screen as a menu
//   on the left and the page beside it, Appearance until another is picked.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Search, X } from 'lucide-react';
import {
  settingsSections, footerTabs, settingsHosts, hostOf, tabsById, navEntryOnPhone, mobileSearchPages, searchSettings,
  settingText, landOnSetting, MOBILE_PAGES, MOBILE_PAGE_LABELS, onPhoneNotice,
  isAdvancedPage, isAdvancedResult, needsAdvanced, REGULAR_SECTIONS,
} from '../components/settings/settingsManifest';
import { AdvancedPeekBanner, AdvancedTag, AdvancedToggle, MoreInAdvanced } from '../components/settings/views/RegularViews';
import { SettingsTabs } from '../components/ui/SettingsTabs';
import { SettingsNavIcon } from '../components/ui/SettingsNavIcon';
import { Button } from '../components/ui/Button';
import { SettingsCard } from '../components/ui/SettingsForm';
import { SettingsViewProvider } from '../components/settings/views/viewContext';
import { DesktopNoticeView } from '../components/settings/views/DesktopNoticeView';
import { useMobileStore } from './store.js';
import KeyboardLayer from './KeyboardLayer.jsx';
import { SETTINGS_LAYER, useBackLayer } from './backStack.js';
import { useT, getMobileLocale } from './i18n.js';
import { BackButton } from './icons.jsx';
import { errorKey } from './errors.js';
import Storage from './settings/Storage.jsx';
import DataUsage from './settings/DataUsage.jsx';
import { PendingActions, Logs } from './settings/Diagnostics.jsx';
import Billing from './billing/Billing.jsx';
import Help from './settings/Help.jsx';
import Transfer from './settings/Transfer.jsx';
import NetworkActivity from './settings/NetworkActivity.jsx';
import Appearance from './settings/Appearance.jsx';
import Language from './settings/Language.jsx';
import { Behavior, Notifications } from './settings/MailPreferences.jsx';
import Fields from './settings/Fields.jsx';
import { Encryption, Security, Tracking } from './settings/Privacy.jsx';
import Templates from './settings/Templates.jsx';
import Unsubscribe from './settings/Unsubscribe.jsx';
import AiProviders from './settings/AiProviders.jsx';
import Accounts from './settings/Accounts.jsx';
import Views from './settings/Views.jsx';
import AutoTags from './settings/AutoTags.jsx';
import { keepInPlace } from './settings/keepInPlace.js';
import { RegularAppearance, RegularMail } from './settings/Regular.jsx';
import { useSplit } from './layout.js';
import { regularPhoneGroups, useSettingsAdvanced } from './settingsTier.js';

const APP_VERSION = import.meta.env?.MV_APP_VERSION || '';

/** Mail preferences' sections on the phone (desktop's behavior, notifications and fields). */
const MAIL_SECTIONS = [['behavior', 'generalSettings.behavior'], ['notifications', 'settings.notifications.notifications'], ['fields', 'fields.section']];

/**
 * Pages opened from another page, not the navigation: `{ parent, titleKey }`. Back returns to the
 * parent (Move to another computer from Accounts).
 */
const SUB_PAGES = {
  transfer: { parent: { nav: 'accounts' }, titleKey: 'settings.transfer.title' },
};

/**
 * Where a page id leads: a manifest page or nav id, or one of the phone's earlier page ids (a
 * caller's `page`, the tour's links). `{ nav, tab, section, sub }`.
 */
export function placeOf(page) {
  const OLD = {
    mail: { nav: 'mail-preferences', section: 'behavior' },
    notifications: { nav: 'mail-preferences', section: 'notifications' },
    transfer: { nav: 'accounts', sub: 'transfer' },
    ai: { nav: 'ai-providers' },
    // The offline window is Storage's download card now.
    offline: { nav: 'storage', tab: 'storage' },
    search: { nav: 'storage', tab: 'storage' },
    dataUsage: { nav: 'storage', tab: 'data-usage' },
    privacy: { nav: 'privacy', tab: 'security' },
    networkActivity: { nav: 'privacy', tab: 'network-activity' },
    pending: { nav: 'diagnostics', tab: 'daemon' },
    quickActions: { nav: 'appearance', section: 'quick-actions' },
    // Desktop's old id for Appearance. Language is a page of its own here, a tab of General on desktop.
    general: { nav: 'appearance' },
    language: { nav: 'language' },
  };
  if (!page || page === 'root') return { nav: 'root' };
  if (OLD[page]) return OLD[page];
  if (settingsHosts[page]) return { nav: page, tab: settingsHosts[page].pages[0] };
  if (hostOf[page]) return { nav: hostOf[page].id, tab: page };
  return { nav: page };
}

/**
 * `page`: the page to open on (the first screen, `'root'`, by default): see `placeOf`; `section`:
 * that page's section to open on (Appearance's, Mail preferences', an account's); `account`: the
 * account Accounts opens on (the issues sheet's Update password). `newView`: Views
 * opens on a new view (once).
 */
export default function Settings({ onClose, onReplayTour, onAddAccount, onBugEmail, version = APP_VERSION, page: startPage = 'root', section: startSection = null, account: startAccount = null, newView = false }) {
  const t = useT();
  const [place, setPlace] = useState(() => (startSection === 'language' && startPage === 'appearance' ? { nav: 'language' }
    : { ...placeOf(startPage), ...(startSection ? { section: startSection } : {}) }));
  const [advanced, setAdvanced] = useSettingsAdvanced();
  const split = useSplit();
  // A page Regular cannot show, opened in Regular: the full page under a banner (see above).
  const [peek, setPeek] = useState(() => !advanced && place.nav !== 'root' && !place.sub && needsAdvanced(place.nav, place.section || null));
  const full = advanced || peek;
  useEffect(() => { if (place.nav === 'root') setPeek(false); }, [place.nav]);
  const enableAdvanced = useCallback(() => { setAdvanced(true); setPeek(false); }, [setAdvanced]);
  const changeAdvanced = (on) => {
    setAdvanced(on);
    setPeek(false);
    // Off on a page only Advanced has (beside the menu on a split screen): the first screen.
    if (!on && place.nav !== 'root' && isAdvancedPage(place.nav)) setPlace({ nav: 'root' });
  };
  const [toggleFound, setToggleFound] = useState(0);
  const [query, setQuery] = useState('');
  const contentRef = useRef(null);
  const searchTarget = useRef(null);
  const [searchNavigation, setSearchNavigation] = useState(0);

  const go = useCallback((next) => setPlace(next), []);
  // System Back on a page goes up one step, as the header's Back does: a page opened from another
  // page to that page, a page to the first screen.
  const back = useCallback(() => {
    setPlace((p) => (p.sub ? SUB_PAGES[p.sub].parent : { nav: 'root' }));
  }, []);
  useBackLayer(place.nav !== 'root', back, SETTINGS_LAYER);
  // A page that holds unsaved edits (Views' editor) asks before the header's Back leaves it.
  const leaveGuard = useRef(null);
  const setLeaveGuard = useCallback((check) => { leaveGuard.current = check; }, []);
  const headerBack = useCallback(() => (leaveGuard.current ? leaveGuard.current(back) : back()), [back]);
  const [pendingNewView, setPendingNewView] = useState(newView);

  const reauthState = useMobileStore((s) => s.reauthState);
  // A change keeps the control that made it under the finger (keepInPlace.js); the body is a new
  // element on every page (its key), so it is held again on each.
  const onKey = place.sub || place.nav;
  useEffect(() => (contentRef.current ? keepInPlace(contentRef.current) : undefined), [onKey]);
  // A search result lands on its setting once its page is open, as desktop's does.
  useEffect(() => {
    if (!searchNavigation) return undefined;
    const root = contentRef.current;
    const labelKey = searchTarget.current;
    if (!root || !labelKey) return undefined;
    return landOnSetting(root, settingText(t(labelKey)));
    // `t` follows the language; a language change is not a new search.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchNavigation]);

  useEffect(() => {
    if (!toggleFound) return undefined;
    const row = document.querySelector('.mv-settings .settings-mode-toggle');
    row?.querySelector('[role="switch"]')?.focus({ preventScroll: true });
    row?.classList.add('settings-search-target');
    const timer = setTimeout(() => row?.classList.remove('settings-search-target'), 1600);
    return () => clearTimeout(timer);
  }, [toggleFound]);

  const reauthCode = reauthState && !reauthState.busy ? reauthState.code : null;
  const atRoot = place.nav === 'root';
  // The page on screen: a split screen's first screen shows Appearance beside the menu, and Regular
  // has Language on its Appearance page.
  const nav = atRoot && split ? 'appearance' : !full && place.nav === 'language' ? 'appearance' : place.nav;
  const host = settingsHosts[nav] ? { id: nav, ...settingsHosts[nav] } : null;
  const entry = host || tabsById[nav];
  const visible = navEntryOnPhone;

  const openResult = (page) => {
    if (page.labelKey === 'settings.mode.showAdvanced') {
      setQuery('');
      setToggleFound((n) => n + 1);
      return;
    }
    setPeek(!advanced && isAdvancedResult(page));
    const to = placeOf(page.id);
    if (page.section && (page.id === 'appearance' || page.id === 'mail-preferences' || page.id === 'accounts')) to.section = page.section;
    searchTarget.current = page.keywords ? page.labelKey : null;
    setQuery('');
    setPlace(to);
    setSearchNavigation((n) => n + 1);
  };
  const results = query.trim() ? searchSettings(t, query, mobileSearchPages) : [];

  // An Advanced page's tag describes its row rather than joining its name.
  const navItem = (tab) => (
    <button key={tab.id} type="button" className="settings-nav-item" data-mv-settings-page={tab.id}
      aria-describedby={advanced && isAdvancedPage(tab.id) ? `mv-settings-adv-${tab.id}` : undefined}
      aria-current={split && nav === tab.id ? 'page' : undefined} onClick={() => { setPeek(false); go(placeOf(tab.id)); }}>
      <SettingsNavIcon id={tab.id} icon={tab.icon} size={17} />
      <span className="settings-nav-label text-sm font-medium">{t(tab.labelKey)}</span>
      {advanced && isAdvancedPage(tab.id) && <AdvancedTag id={`mv-settings-adv-${tab.id}`} />}
    </button>
  );

  // Regular calls Mail preferences "Mail" and Billing "Premium", as its menu does.
  const regularTitle = { 'mail-preferences': 'settings.mode.mail', billing: 'common.premium' }[nav];
  const pageTitle = place.sub ? t(SUB_PAGES[place.sub].titleKey) : regularTitle && !full ? t(regularTitle) : entry ? t(entry.labelKey) : '';
  const title = !split && atRoot ? t('mobile.settings.title') : split && !place.sub ? t('mobile.settings.title') : pageTitle;
  const description = !split && !place.sub && !host && full && entry?.descriptionKey ? t(entry.descriptionKey) : null;

  /** A host page's or a section's content: desktop's views (settings/). */
  const pageContent = (id) => {
    switch (id) {
      case 'behavior': return <Behavior />;
      case 'notifications': return <Notifications />;
      case 'fields': return <Fields />;
      case 'storage': return <Storage />;
      case 'data-usage': return <DataUsage />;
      case 'security': return <Security />;
      case 'tracking': return <Tracking />;
      case 'encryption': return <Encryption />;
      case 'network-activity': return <NetworkActivity />;
      case 'daemon': return <PendingActions />;
      case 'logs': return <Logs />;
      default: return null;
    }
  };

  const tabbed = (tabs, value, onChange, label) => (
    <SettingsTabs tabs={tabs} value={value} onChange={onChange} label={label}>
      {pageContent(value)}
    </SettingsTabs>
  );

  let body = null;
  if (place.sub === 'transfer') body = <Transfer />;
  else if (!full && nav === 'appearance') body = <RegularAppearance onEnableAdvanced={enableAdvanced} />;
  else if (!full && nav === 'mail-preferences') body = <RegularMail onEnableAdvanced={enableAdvanced} />;
  else if (host) {
    const pages = host.pages.filter((id) => navEntryOnPhone({ id }));
    const tab = pages.includes(place.tab) ? place.tab : pages[0];
    body = tabbed(pages.map((id) => ({ id, label: t(MOBILE_PAGE_LABELS[id] || tabsById[id].labelKey) })), tab, (id) => go({ nav, tab: id }), t(host.labelKey));
  } else if (entry && onPhoneNotice(MOBILE_PAGES[nav])) {
    body = <DesktopNoticeView feature={t(entry.labelKey)} icon={entry.icon} />;
  } else if (nav === 'appearance') {
    body = <Appearance section={place.section} onSectionChange={(section) => setPlace((p) => ({ ...p, section }))} />;
  } else if (nav === 'language') {
    body = <Language version={version} />;
  } else if (nav === 'mail-preferences') {
    const section = MAIL_SECTIONS.some(([id]) => id === place.section) ? place.section : 'behavior';
    body = tabbed(MAIL_SECTIONS.map(([id, key]) => ({ id, label: t(key) })), section, (id) => go({ nav, section: id }), t('settings.navigation.mailPreferences'));
  } else if (nav === 'accounts') {
    body = (
      <>
        {reauthCode && <p className="settings-form text-sm text-mail-danger" role="alert">{t(errorKey(reauthCode))}</p>}
        <Accounts account={startAccount} section={place.section} onSectionChange={(section) => setPlace((p) => ({ ...p, section }))} onAddAccount={onAddAccount}
          // Moving to another computer is Devices, an Advanced section: Regular leaves it out.
          onExport={full ? () => go({ nav: 'accounts', sub: 'transfer' }) : null}
          {...(full ? {} : { sections: REGULAR_SECTIONS.accounts, footer: <MoreInAdvanced pageId="accounts" onEnable={enableAdvanced} phone /> })} />
      </>
    );
  } else if (nav === 'templates') {
    body = <Templates />;
  } else if (nav === 'views') {
    body = <Views startNew={pendingNewView} onStarted={() => setPendingNewView(false)} onLeaveGuard={setLeaveGuard} />;
  } else if (nav === 'auto-tags') {
    body = <AutoTags />;
  } else if (nav === 'ai-providers') {
    body = <AiProviders />;
  } else if (nav === 'unsubscribe') {
    body = <Unsubscribe />;
  } else if (nav === 'billing') {
    body = <Billing />;
  } else if (nav === 'help') {
    body = <Help onReplayTour={onReplayTour} onBugEmail={onBugEmail} version={version} />;
  }

  const menu = (
    <div className="settings-sidebar mv-settings__nav">
      <nav className="settings-navigation" aria-label={t('mobile.settings.title')}>
        <div className="settings-search">
          <Search size={15} aria-hidden="true" />
          <input value={query} onChange={(event) => setQuery(event.target.value)} type="search"
            aria-label={t('settings.navigation.searchSetting')} placeholder={t('settings.navigation.searchSetting')} />
          {query && <Button variant="ghost" icon size="xs" onClick={() => setQuery('')} aria-label={t('common.clear')}><X size={14} /></Button>}
        </div>
        <div className="settings-nav-pages">
          {query.trim() ? (
            <SettingsCard className="settings-nav-group">
              <p className="settings-nav-heading" role="status">{t('settings.navigation.results', { count: results.length })}</p>
              {results.map((page) => (
                <button key={`${page.id}-${page.section || ''}-${page.labelKey}`} type="button" className="settings-nav-item settings-search-result"
                  aria-describedby={!advanced && isAdvancedResult(page) ? `mv-settings-adv-${page.id}-${page.section || ''}-${page.labelKey}` : undefined}
                  onClick={() => openResult(page)}>
                  <SettingsNavIcon id={page.id} icon={page.icon} size={17} />
                  <span className="settings-search-result-copy"><span>{t(page.labelKey)}</span>
                    {page.section && <small>{t(tabsById[page.id].labelKey)}{page.sectionKey && ` · ${t(page.sectionKey)}`}</small>}
                  </span>
                  {!advanced && isAdvancedResult(page) && <AdvancedTag id={`mv-settings-adv-${page.id}-${page.section || ''}-${page.labelKey}`} />}
                </button>
              ))}
              {results.length === 0 && <p className="px-3 py-2 text-sm text-mail-text-muted">{t('settings.navigation.searchHint')}</p>}
            </SettingsCard>
          ) : !advanced ? regularPhoneGroups().map((group, i) => (
            <SettingsCard key={group.labelKey || i} className="settings-nav-group">
              {group.labelKey && <p className="settings-nav-heading">{t(group.labelKey)}</p>}
              {group.tabs.map(navItem)}
            </SettingsCard>
          )) : (
            <>
              {settingsSections.map((section) => {
                // Language is a tab of Mail preferences on desktop, a row of its own beside it here.
                const tabs = [...section.tabs, ...(section.ids.includes('mail-preferences') ? [tabsById.language] : [])].filter(visible);
                return tabs.length ? (
                  <SettingsCard key={section.labelKey} className="settings-nav-group">
                    <p className="settings-nav-heading">{t(section.labelKey)}</p>
                    {tabs.map(navItem)}
                  </SettingsCard>
                ) : null;
              })}
            </>
          )}
        </div>
        {!query.trim() && advanced && <div className="settings-nav-footer"><SettingsCard className="settings-nav-group">{footerTabs.filter(visible).map(navItem)}</SettingsCard></div>}
        {!query.trim() && (
          <div className="mv-settings__mode">
            <SettingsCard className="settings-nav-group"><AdvancedToggle on={advanced} onChange={changeAdvanced} hint={!advanced} /></SettingsCard>
            {!advanced && <p className="mv-settings__mode-foot">{t('settings.mode.searchFinds')}</p>}
          </div>
        )}
      </nav>
    </div>
  );

  return (
    <KeyboardLayer as="section" className="mv-settings mv-shared-ui" scroll=".mv-settings__body" role="dialog" aria-modal="true" aria-label={t('mobile.settings.title')}>
      <SettingsViewProvider t={t} locale={getMobileLocale()}>
        <header className="settings-header mv-settings__header">
          <div className="settings-header-context flex items-center gap-3 min-w-0">
            <BackButton onClick={(split ? !place.sub : atRoot) ? onClose : headerBack} />
            <div className="settings-header-title min-w-0">
              <h1 className="text-lg font-semibold text-mail-text truncate">{title}</h1>
              {description && <p className="settings-page-description">{description}</p>}
            </div>
          </div>
        </header>
        {split ? (
          <div className="mv-settings__split">
            <div className="mv-settings__menu settings-content">{menu}</div>
            <div className="mv-settings__body mv-settings__page settings-content" ref={contentRef} key={onKey} data-mv-settings-on={onKey} data-page={place.tab || nav}>
              {!place.sub && <div className="mv-settings__page-head"><h2>{pageTitle}</h2>{entry?.descriptionKey && full && !host && <p className="settings-page-description">{t(entry.descriptionKey)}</p>}</div>}
              {peek && <AdvancedPeekBanner onKeep={enableAdvanced} />}
              {body}
            </div>
          </div>
        ) : (
          <div className="mv-settings__body settings-content" ref={contentRef} key={onKey} data-mv-settings-on={onKey} data-page={place.tab || nav}>
            {atRoot ? menu : <>{peek && <AdvancedPeekBanner onKeep={enableAdvanced} />}{body}</>}
          </div>
        )}
      </SettingsViewProvider>
    </KeyboardLayer>
  );
}
