import React, { useEffect, useState } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { useT } from '../i18n/index.js';

// The main window on Windows has no native frame (tauri.windows.conf.json sets
// decorations:false), so this strip is its title bar: a drag region in the
// app's own colours with minimize, maximize and close on the right. Close goes
// through CloseRequested, so it hides to the tray exactly like the native one.
export function WindowCaption() {
  const t = useT();
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    const win = getCurrentWindow();
    let unlisten;
    let alive = true;
    const sync = () => win.isMaximized().then((m) => { if (alive) setMaximized(m); }).catch(() => {});
    sync();
    win.onResized(sync).then((fn) => { if (alive) unlisten = fn; else fn(); }).catch(() => {});
    return () => { alive = false; unlisten?.(); };
  }, []);

  const win = () => getCurrentWindow();
  return (
    <div className="window-caption" data-tauri-drag-region data-testid="window-caption">
      <button type="button" className="window-caption-btn" tabIndex={-1}
        aria-label={t('common.minimize')} title={t('common.minimize')}
        onClick={() => win().minimize()}>
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M0 5h10" stroke="currentColor" /></svg>
      </button>
      <button type="button" className="window-caption-btn" tabIndex={-1}
        aria-label={maximized ? t('common.restoreWindow') : t('common.maximize')}
        title={maximized ? t('common.restoreWindow') : t('common.maximize')}
        onClick={() => win().toggleMaximize()}>
        {maximized
          ? <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" fill="none" stroke="currentColor"><path d="M2.5 2.5V.5h7v7h-2" /><rect x=".5" y="2.5" width="7" height="7" /></svg>
          : <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" fill="none" stroke="currentColor"><rect x=".5" y=".5" width="9" height="9" /></svg>}
      </button>
      <button type="button" className="window-caption-btn window-caption-close" tabIndex={-1}
        aria-label={t('common.close')} title={t('common.close')}
        onClick={() => win().close()}>
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M0 0l10 10M10 0L0 10" stroke="currentColor" /></svg>
      </button>
    </div>
  );
}
