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

/** The views picked: a pick of null (or none saved) is desktop's "every view". */
const pickedOf = (prefs, views) => (Array.isArray(prefs?.hideViewMailViews) ? prefs.hideViewMailViews : (views || []).map((v) => v.id));

/** The view ids the engine hides, or null when nothing is hidden. */
export function hiddenViewIds(prefs, views) {
  if (!prefs?.hideViewMail) return null;
  const picked = pickedOf(prefs, views);
  const live = (views || []).map((v) => v.id).filter((id) => picked.includes(id));
  return live.length ? live : null;
}

/** The hidden mail of one folder (`members` from `mobile.views.setHidden`), INBOX in any case. */
function hiddenOf(members, accountId, path) {
  const of = members?.[accountId];
  if (!of) return null;
  const key = Object.keys(of).find((k) => k === path || (String(k).toUpperCase() === 'INBOX' && String(path).toUpperCase() === 'INBOX'));
  return key ? of[key] : null;
}

/** `folders` with each unread count less its hidden unread mail (desktop's `unreadByMailbox`). */
export function foldersLessHidden(folders, accountId, members) {
  if (!members?.[accountId] || !Array.isArray(folders)) return folders;
  return folders.map((f) => {
    const gone = hiddenOf(members, accountId, f.path)?.unread || 0;
    return gone ? { ...f, unseen: Math.max(0, (f.unseen || 0) - gone) } : f;
  });
}

/** Each account's inbox count (store `unread`) less its inbox's hidden unread mail. */
export function unreadLessHidden(unread, members) {
  if (!members) return unread;
  return Object.fromEntries(Object.entries(unread || {}).map(([id, n]) => [id, Math.max(0, n - (hiddenOf(members, id, 'INBOX')?.unread || 0))]));
}

export default function HideViewMailSheet({ views, prefs, onSave, onClose }) {
  const t = useT();
  const [on, setOn] = useState(Boolean(prefs?.hideViewMail));
  const [picked, setPicked] = useState(() => new Set(pickedOf(prefs, views)));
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
