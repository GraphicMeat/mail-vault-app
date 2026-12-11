// Desktop's Hide view mail (components/HideViewMailButton.jsx) on the phone: from the drawer's
// Views heading, a sheet with the switch and the views to hide. Saved as desktop's prefs
// (`hideViewMail`, `hideViewMailViews`, so a desktop import carries them); App.jsx tells the
// engine (`mobile.views.setHidden`, `hiddenViewIds`), which leaves those views' mail out of the
// folder lists. One pick for every folder: desktop's per-account and per-folder picks stay on
// desktop.
import React, { useState } from 'react';
import { Button } from '../components/ui/Button.jsx';
import { ToggleSwitch } from '../components/ui/ToggleSwitch';
import { viewLabel } from '../utils/viewLabel.js';
import Sheet from './Sheet.jsx';
import { useT } from './i18n.js';

/** The view ids the engine hides, or null when nothing is hidden. */
export function hiddenViewIds(prefs, views) {
  if (!prefs?.hideViewMail) return null;
  const picked = Array.isArray(prefs.hideViewMailViews) ? prefs.hideViewMailViews : [];
  const live = (views || []).map((v) => v.id).filter((id) => picked.includes(id));
  return live.length ? live : null;
}

export default function HideViewMailSheet({ views, prefs, onSave, onClose }) {
  const t = useT();
  const [on, setOn] = useState(Boolean(prefs?.hideViewMail));
  const [picked, setPicked] = useState(() => new Set(Array.isArray(prefs?.hideViewMailViews) ? prefs.hideViewMailViews : []));
  const all = views.length > 0 && views.every((v) => picked.has(v.id));
  const flip = (id) => setPicked((s) => {
    const next = new Set(s);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const save = () => {
    onSave({ hideViewMail: on, hideViewMailViews: views.map((v) => v.id).filter((id) => picked.has(id)) });
    onClose();
  };
  return (
    <Sheet kind="sheet" label={t('list.hideViewMailPickTitle')} onClose={onClose}>
      <div className="mv-sheet__grip" aria-hidden="true" />
      <h2 className="mv-sheet__title">{t('list.hideViewMailPickTitle')}</h2>
      <div className="mv-hide-views__row">
        <span>{t('list.hideViewMail')}</span>
        <ToggleSwitch label={t('list.hideViewMail')} active={on} onClick={() => setOn((v) => !v)} />
      </div>
      <p className="mv-sheet__note">{t('list.hideViewMailPickHint')}</p>
      <div className="mv-hide-views__list">
        {views.map((v) => (
          <label key={v.id} className="mv-hide-views__view">
            <input type="checkbox" className="custom-checkbox" checked={picked.has(v.id)} onChange={() => flip(v.id)} aria-label={viewLabel(v, t)} />
            <span dir="auto">{viewLabel(v, t)}</span>
          </label>
        ))}
      </div>
      <div className="mv-tour-prompt__actions">
        <Button variant="ghost" size="touch" onClick={() => setPicked(all ? new Set() : new Set(views.map((v) => v.id)))}>
          {t(all ? 'list.hideViewMailClearAll' : 'list.hideViewMailSelectAll')}
        </Button>
        <Button variant="primary" size="touch" onClick={save}>{t('list.hideViewMailOk')}</Button>
      </div>
    </Sheet>
  );
}
