import React, { useId, useRef, useEffect } from 'react';
import { SettingsPageLayout } from './SettingsForm';

/**
 * Where a tab bar that scrolls sideways can still go: `data-overflow` is `start`, `end`, `start
 * end` or absent, for a narrow screen's edge fade.
 */
function markOverflow(strip) {
  const more = strip.scrollWidth - strip.clientWidth > 1;
  const sides = more ? [strip.scrollLeft > 1 && 'start', strip.scrollLeft < strip.scrollWidth - strip.clientWidth - 1 && 'end'].filter(Boolean) : [];
  if (sides.length) strip.setAttribute('data-overflow', sides.join(' '));
  else strip.removeAttribute('data-overflow');
}

/**
 * The app's tab element (DESIGN.md "Tabs"): one rounded capsule, centred in its container, each tab
 * a pill and the open one a raised pill. Every strip of tabs in the app is this bar, desktop and
 * phone. Arrows, Home and End move between tabs (roving tabindex); a bar wider than its container
 * scrolls from its first tab, keeps the open tab in sight and fades at the side that has more.
 *
 * `tabs`: `{ id, label, tabId?, panelId?, testId?, disabled? }`, `label` any node (an icon, a
 * count). `tabId`/`panelId`: the ids a strip with its own panel needs (`aria-controls`).
 * `highlight`: the bar is called out (an accent ring; a lesson left untried, DESIGN.md "Lessons").
 */
export function TabBar({ tabs, value, onChange, label, highlight = false, className = '', testId, barRef }) {
  const strip = useRef(null);
  // A bar wider than its container keeps the open tab in sight (its own scroll only: no page moves)
  // and says which side has more.
  useEffect(() => {
    const el = strip.current;
    if (!el) return undefined;
    const active = el.querySelector('[aria-selected="true"]');
    if (active && el.scrollWidth > el.clientWidth) {
      const left = active.getBoundingClientRect().left - el.getBoundingClientRect().left + el.scrollLeft;
      const right = left + active.offsetWidth;
      if (left < el.scrollLeft) el.scrollLeft = Math.max(0, left - 24);
      else if (right > el.scrollLeft + el.clientWidth) el.scrollLeft = right - el.clientWidth + 24;
    }
    markOverflow(el);
    const onScroll = () => markOverflow(el);
    el.addEventListener('scroll', onScroll, { passive: true });
    const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(onScroll) : null;
    resize?.observe(el);
    return () => { el.removeEventListener('scroll', onScroll); resize?.disconnect(); };
  }, [value, tabs.length]);
  const pickWithKey = (event, index) => {
    const next = event.key === 'ArrowRight' ? (index + 1) % tabs.length
      : event.key === 'ArrowLeft' ? (index - 1 + tabs.length) % tabs.length
      : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : null;
    if (next === null) return;
    event.preventDefault();
    onChange(tabs[next].id);
    event.currentTarget.parentElement.children[next]?.focus();
  };
  const setRef = (el) => {
    strip.current = el;
    if (typeof barRef === 'function') barRef(el);
    else if (barRef) barRef.current = el;
  };
  return (
    <div className={`tab-bar-row ${className}`.trim()}>
      <div ref={setRef} role="tablist" aria-label={label} data-testid={testId}
        data-highlight={highlight ? 'true' : undefined} className="tab-bar">
        {tabs.map((tab, index) => (
          <button key={tab.id} type="button" role="tab" id={tab.tabId} data-testid={tab.testId}
            aria-selected={value === tab.id} aria-controls={tab.panelId} disabled={tab.disabled}
            tabIndex={value === tab.id ? 0 : -1} className="tab-bar-tab"
            onKeyDown={event => pickWithKey(event, index)} onClick={() => onChange(tab.id)}>
            {tab.label}
          </button>
        ))}
      </div>
    </div>
  );
}

/**
 * The tab bar over one panel, for every settings subpage and a lesson's tabs: the same keys, and the
 * panel (`tabpanel`) labelled by the open tab. `highlight`: TabBar's.
 */
export function SettingsTabs({ tabs, value, onChange, label, highlight = false, barRef, children }) {
  const id = useId();
  const root = useRef(null);
  useEffect(() => {
    // A new page starts at its top. A tab set inside a page (Quick actions'
    // surfaces) only swaps the part under it: the page stays where it is.
    if (root.current?.parentElement?.closest('.settings-tabbed-page')) return;
    const scroller = root.current?.closest('.settings-content');
    if (scroller) scroller.scrollTop = 0;
  }, [value]);
  return (
    <div ref={root} className="settings-tabbed-page">
      <TabBar tabs={tabs.map(tab => ({ ...tab, tabId: `${id}-${tab.id}`, panelId: `${id}-panel` }))}
        value={value} onChange={onChange} label={label} highlight={highlight} barRef={barRef} />
      <SettingsPageLayout id={`${id}-panel`} role="tabpanel" aria-labelledby={`${id}-${value}`} tabIndex={0}>
        {children}
      </SettingsPageLayout>
    </div>
  );
}
