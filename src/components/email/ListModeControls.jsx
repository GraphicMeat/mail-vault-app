import { ControlToggle } from '../ui/primitives.js';
import React from 'react';
import { Clock3, List, Network } from 'lucide-react';
import { useT } from '../../i18n/index.js';
import '../../styles/explorer.css';

/** The list toolbar's Timeline button: the month headers and the date rail, on or off. */
export function TimelineToggle({ on, onToggle }) {
  const t = useT();
  return (
    <ControlToggle type="button" data-testid="timeline-toggle" className={`mail-toolbar-button ${on ? 'is-active' : ''}`}
      aria-pressed={on} title={t('list.timelineToggle')} onClick={onToggle}>
      <Clock3 size={14} /><span className="mail-toolbar-label">{t('list.timeline')}</span>
    </ControlToggle>
  );
}

/**
 * The list toolbar's List / Explorer switch, pinned to its right end. `children`: drawn before the
 * two buttons (a view's Reset). Shared with lesson 18's sample, where it switches the sample only.
 */
export function ListViewSwitch({ explorer, onList, onExplorer, children = null }) {
  const t = useT();
  return (
    <div className="mail-list-view-switch" role="group" aria-label={t('explorer.view')}>
      {children}
      <ControlToggle type="button" data-testid="mail-view-list" className="mail-toolbar-button" aria-pressed={!explorer}
        title={t('explorer.list')} onClick={onList}>
        <List size={14} /><span className="mail-toolbar-label">{t('explorer.list')}</span></ControlToggle>
      <ControlToggle type="button" data-testid="mail-view-explorer" className="mail-toolbar-button" aria-pressed={explorer}
        title={t('explorer.name')} onClick={onExplorer}>
        <Network size={14} /><span className="mail-toolbar-label">{t('explorer.name')}</span></ControlToggle>
    </div>
  );
}
