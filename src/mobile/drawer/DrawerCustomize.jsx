// Desktop's Customize Sidebar on the phone: the drawer's shortcuts it can hide, each a switch, kept
// in desktop's `sidebarHidden` map (utils/sidebarCustomize.js), so a desktop import carries it.
// `available`: the shortcut keys this drawer draws (desktop's SIDEBAR_SHORTCUTS that the phone has).
import React from 'react';
import { useT } from '../i18n.js';
import Sheet from '../Sheet.jsx';
import { SHORTCUT_LABELS } from '../../utils/sidebarCustomize.js';
import { ToggleSwitch } from '../../components/ui/ToggleSwitch';

export default function DrawerCustomize({ hidden, available, onSave, onClose }) {
  const t = useT();
  return (
    <Sheet kind="sheet" label={t('sidebar.customize.open')} onClose={onClose}>
      <div className="mv-customize" data-mv-drawer-customize>
        <div className="mv-sheet__grip" aria-hidden="true" />
        <h2 className="mv-sheet__title">{t('sidebar.customize.shortcuts')}</h2>
        {available.map((key) => {
          const shown = hidden?.[key] !== true;
          return (
            <div key={key} className="mv-hide-views__row">
              <span>{t(SHORTCUT_LABELS[key])}</span>
              <ToggleSwitch label={t(SHORTCUT_LABELS[key])} active={shown} onClick={() => onSave({ ...(hidden || {}), [key]: shown })} />
            </div>
          );
        })}
      </div>
    </Sheet>
  );
}
