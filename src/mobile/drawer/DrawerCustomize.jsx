// Desktop's Customize Sidebar on the phone (components/sidebar/SidebarCustomize.jsx `SidebarEditPanel`),
// under desktop's setting names so a desktop import carries them (utils/sidebarCustomize.js): a
// switch per shortcut the drawer draws (`available`, `sidebarHidden`), where they sit (above or
// below the folders, `sidebarShortcutsAt`), All Inboxes (`sidebarHidden.allInboxes`), the accounts'
// order inside their groups (`accountOrder`, arrows as desktop's, bounded to the group), and the bottom bar (Focus and the privacy switch,
// `sidebarFooter`). Desktop's links row and download progress have no place on the phone: listed,
// saying they are on desktop.
import React from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { useT } from '../i18n.js';
import Sheet from '../Sheet.jsx';
import { useMobileStore } from '../store.js';
import { SHORTCUT_LABELS, moveVisibleAccount } from '../../utils/sidebarCustomize.js';
import { orderedAccounts } from '../prefs.js';
import { groupedAccounts } from '../accountGroups.js';
import { ToggleSwitch } from '../../components/ui/ToggleSwitch';

const nameOf = (a) => (a.displayName && a.displayName !== a.email ? a.displayName : a.email);

function Row({ label, on, onFlip }) {
  return (
    <div className="mv-hide-views__row">
      <span>{label}</span>
      <ToggleSwitch label={label} active={on} onClick={onFlip} />
    </div>
  );
}

export default function DrawerCustomize({ available = [], accounts = [], onClose }) {
  const t = useT();
  const prefs = useMobileStore((s) => s.prefs);
  const save = (next) => useMobileStore.getState().setPrefs(next);
  const hidden = prefs.sidebarHidden || {};
  const flip = (key) => save({ sidebarHidden: { ...hidden, [key]: hidden[key] !== true } });
  const at = prefs.sidebarShortcutsAt === 'bottom' ? 'bottom' : 'top';
  // Every account in order, hidden ones too, so a hidden account keeps its place (desktop's
  // `moveVisibleAccount`).
  const everyAccount = useMobileStore((s) => s.accounts);
  // Desktop's `EditAccountGroup`: the accounts inside their groups (ungrouped first), the arrows
  // moving an account within its own group only.
  const sections = groupedAccounts(accounts, prefs);
  const move = (id, delta, groupIds) => {
    const fullIds = orderedAccounts(everyAccount?.length ? everyAccount : accounts, prefs.accountOrder).map((a) => a.id);
    save({ accountOrder: moveVisibleAccount(fullIds, groupIds, id, delta) });
  };
  return (
    <Sheet kind="sheet" label={t('sidebar.customize.open')} onClose={onClose}>
      <div className="mv-customize" data-mv-drawer-customize>
        <div className="mv-sheet__grip" aria-hidden="true" />
        <h2 className="mv-sheet__title">{t('sidebar.customize.shortcuts')}</h2>
        {available.map((key) => (
          <Row key={key} label={t(SHORTCUT_LABELS[key])} on={hidden[key] !== true} onFlip={() => flip(key)} />
        ))}
        <h3 className="mv-customize__label">{t('sidebar.customize.position')}</h3>
        <div role="group" className="settings-segments mv-customize__segments" aria-label={t('sidebar.customize.position')}>
          {[['top', 'sidebar.customize.above'], ['bottom', 'sidebar.customize.below']].map(([value, label]) => (
            <button type="button" key={value} aria-pressed={at === value} onClick={() => save({ sidebarShortcutsAt: value })}>{t(label)}</button>
          ))}
        </div>
        <h2 className="mv-sheet__title">{t('workspace.accounts')}</h2>
        <Row label={t('sidebar.allInboxes')} on={hidden.allInboxes !== true} onFlip={() => flip('allInboxes')} />
        {accounts.length > 1 && sections.map((section) => {
          const ids = section.accounts.map((a) => a.id);
          return (
            <div key={section.name ?? ''} className="mv-customize__group" role={section.name ? 'group' : undefined} aria-label={section.name || undefined}>
              {section.name && <div className="mv-customize__group-name" dir="auto">{section.name}</div>}
              {section.accounts.map((a, i) => (
                <div key={a.id} className="mv-hide-views__row" data-mv-customize-account={a.id}>
                  <span dir="auto">{nameOf(a)}</span>
                  <span className="mv-customize__arrows">
                    <button type="button" className="mv-customize__arrow" aria-label={t('sidebar.customize.moveUp', { name: nameOf(a) })} disabled={i === 0} onClick={() => move(a.id, -1, ids)}>
                      <ChevronUp size={16} aria-hidden="true" />
                    </button>
                    <button type="button" className="mv-customize__arrow" aria-label={t('sidebar.customize.moveDown', { name: nameOf(a) })} disabled={i === ids.length - 1} onClick={() => move(a.id, 1, ids)}>
                      <ChevronDown size={16} aria-hidden="true" />
                    </button>
                  </span>
                </div>
              ))}
            </div>
          );
        })}
        <h2 className="mv-sheet__title">{t('sidebar.customize.bottomBarHeading')}</h2>
        <Row label={t('sidebar.customize.bottomBar')} on={prefs.sidebarFooter !== false} onFlip={() => save({ sidebarFooter: prefs.sidebarFooter === false })} />
        <p className="mv-sheet__note">
          {t('mobile.quickActions.onDesktop', { name: t('sidebar.customize.links') })}
          <br />
          {t('mobile.quickActions.onDesktop', { name: t('sidebar.customize.progress') })}
        </p>
      </div>
    </Sheet>
  );
}
