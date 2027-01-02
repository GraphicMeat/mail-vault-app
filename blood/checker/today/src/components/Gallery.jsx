// Every part of today's MailVault in every state, one at a time: window.show(key).
// The file's path ends in src/components/*.jsx on purpose: the app's own plugin then gives the plain
// elements below the same react-aria shape as the app's.
import React, { useLayoutEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { AnimatePresence, MotionConfig, MotionGlobalConfig } from 'framer-motion';
import { Archive, Loader, Search, Star, Trash2, Undo2 } from 'lucide-react';
import { Tooltip, TooltipTrigger, Button as AriaButton } from 'react-aria-components';
import {
  Avatar, Button, Combobox, Dialog, InfoPopover, MenuItem, Popover, ProgressRing, SegmentedChoice, SegmentedControl,
  SettingRow, SettingsField, Spin, TabBar, ToastShell, ToggleSwitch, TomSelectField, TypeaheadChips,
} from '@app/components/ui/index.js';
import { ChoiceCards } from '@app/components/ui/ChoiceCards';
import { ConfirmDialog } from '@app/components/ConfirmDialog.jsx';
import { Toast } from '@app/components/Toast.jsx';
import { RestoreTray } from '@app/components/RestoreTray.jsx';
import { CompactThreadCount } from '@app/components/ThreadRow.jsx';
import { TagChipsView } from '@app/components/tags/TagViews.jsx';
import { SettingsViewProvider } from '@app/components/settings/views/viewContext.jsx';
import { SearchControls } from '@app/components/ui/primitives.js';
import { useSettingsStore } from '@app/stores/settingsStore.js';
import { useT } from '@app/i18n/index.js';
import '@app/styles/index.css';
import '@app/ui/mail/index.css';

const nothing = () => {};
const THREE = [{ value: 'a', label: 'Every day' }, { value: 'b', label: 'Every week' }, { value: 'c', label: 'Never' }];
const TABS = [{ id: 'a', label: 'General' }, { id: 'b', label: 'Signature' }, { id: 'c', label: 'Rules', disabled: true }];
const REST = ['rest', 'hover', 'focus', 'pressed', 'disabled'];

/** key -> { draw, root, act, target, inside }: `root` finds the part (else the first element drawn), `act` is done by a real
    pointer or key, `inside` is the place in the app whose styles the part has. */
const cases = {};
const PLACES = {
  settings: /^(switch|checkbox|field\.(empty|filled)|textarea|numberfield|select|combobox|segmented|choicecards|tabs|chip\.field|settingrow)\b/,
  search: /^searchfield/,
};
const add = (name, states, draw, more = {}) => states.forEach(state => {
  const act = ['hover', 'focus', 'pressed', 'open'].includes(state) ? state : undefined;
  const key = `${name}.${state}`;
  cases[key] = { act, inside: Object.keys(PLACES).find(p => PLACES[p].test(key)), ...more, draw: () => draw(state) };
});

for (const variant of ['primary', 'secondary', 'danger', 'subtle', 'accentTint', 'dangerTint', 'ghost', 'link'])
  add(`button.${variant}`, REST, s => <Button variant={variant} disabled={s === 'disabled'}>Archive</Button>);
for (const size of ['xs', 'sm', 'lg']) add(`button.${size}`, ['rest'], () => <Button size={size}>Archive</Button>);
add('button.icon', ['rest'], () => <Button><Archive size={14} />Archive</Button>);
add('button.pill', ['rest'], () => <Button pill>Archive</Button>);
add('button.primary', ['loading'], () => <Button variant="primary" loading>Archive</Button>);
add('iconbutton.ghost', REST, s => <Button variant="ghost" icon aria-label="Star" disabled={s === 'disabled'}><Star size={18} /></Button>);
for (const [size, px] of [['xs', 14], ['sm', 16], ['lg', 18]]) add(`iconbutton.${size}`, ['rest'], () => <Button variant="ghost" size={size} icon aria-label="Star"><Star size={px} /></Button>);

add('switch.off', REST, s => <ToggleSwitch label="Sounds" active={false} onClick={nothing} disabled={s === 'disabled'} />);
add('switch.on', REST, s => <ToggleSwitch label="Sounds" active onClick={nothing} disabled={s === 'disabled'} />);
for (const [name, more] of [['off', { checked: false }], ['on', { checked: true }]])
  add(`checkbox.${name}`, REST, s => <input type="checkbox" className="custom-checkbox" aria-label="Keep a copy" {...more} onChange={nothing} disabled={s === 'disabled'} />);

const inForm = (control, width = 320) => <div style={{ width }}><SettingsField label="Name">{control}</SettingsField></div>;
const FIELD = 'w-full px-3 py-2 bg-mail-bg border border-mail-border rounded-lg text-sm text-mail-text placeholder-mail-text-muted focus:border-mail-accent focus:outline-none transition-all';
for (const [name, value] of [['empty', ''], ['filled', 'Ona Example']]) {
  add(`field.${name}`, ['rest', 'hover', 'focus', 'disabled'], s => inForm(<input type="text" aria-label="Name" placeholder="Your name" value={value} onChange={nothing} disabled={s === 'disabled'} />), { root: 'input' });
  add(`field.dialog.${name}`, ['rest', 'focus'], () => <div style={{ width: 320 }}><input type="text" aria-label="Name" className={FIELD} placeholder="Your name" value={value} onChange={nothing} /></div>, { root: 'input' });
  add(`textarea.${name}`, ['rest', 'focus'], () => inForm(<textarea aria-label="Note" placeholder="Write a note" value={value && 'First line\nSecond line'} onChange={nothing} />), { root: 'textarea' });
}
add('numberfield.plain', ['rest', 'focus'], () => <input type="number" aria-label="Days" className="w-20 px-3 py-2 text-sm bg-mail-surface border border-mail-border rounded-lg text-mail-text focus:outline-none focus:ring-1 focus:ring-mail-accent" value={30} min={1} max={90} onChange={nothing} />, { root: 'input' });
add('numberfield.steps', ['rest'], () => <Spin value={8} label="Hour" onStep={nothing} onType={nothing} testId="hour" />);

const LeadingSearch = ({ draft }) => <div style={{ width: 400 }}><SearchControls label="Search" leading={<button type="button" aria-label="Search"><Search size={19} aria-hidden /></button>} trailing={null} keys={[]} tags={[]} privateTag={x => x}
  draft={draft} inputRef={{ current: null }} placeholder="Search mail" onDraftChange={nothing} onSubmit={nothing} onFocus={nothing} options={[]} pick={nothing} menuOpen matchingRecent={[]} /></div>;
add('searchfield.empty', ['rest', 'focus'], () => <LeadingSearch draft="" />, { root: '.review-search', target: 'input' });
add('searchfield.filled', ['rest'], () => <LeadingSearch draft="invoice" />, { root: '.review-search', target: 'input' });

const Picked = ({ disabled }) => <div style={{ width: 240 }}><select aria-label="Backup" value="a" onChange={nothing} disabled={disabled}>{THREE.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}</select></div>;
add('select.plain', REST, s => <Picked disabled={s === 'disabled'} />, { root: '.review-field button' });
add('select.plain', ['open'], () => <Picked />, { root: '.review-popover', target: '.review-field button' });
const combo = more => <div style={{ width: 240 }}><Combobox ariaLabel="Backup" options={THREE} value="b" onChange={nothing} {...more} /></div>;
add('combobox.plain', ['rest', 'hover', 'focus', 'disabled'], s => combo({ disabled: s === 'disabled' }), { root: '.review-combo', target: '.review-combo' });
add('combobox.plain', ['open'], () => combo(), { root: '.review-popover', target: '.review-combo button' });
add('combobox.empty', ['rest'], () => <div style={{ width: 240 }}><TomSelectField label="Folder" value="" options={THREE} placeholder="Pick one" onChange={nothing} /></div>, { root: '.review-combo' });

const segments = () => <SegmentedChoice label="Backup" options={THREE} value="b" onChange={nothing} />;
add('segmented.plain', ['rest', 'hover'], segments, { target: '.review-choice' });
add('segmented.plain', ['focus'], segments, { target: '.review-choice[data-selected]' });
add('segmented.settings', ['rest'], () => <SegmentedControl label="Backup" options={THREE} value="b" onChange={nothing} />);
add('segmented.plain', ['disabled'], () => <SegmentedChoice label="Backup" options={THREE.map(o => ({ ...o, disabled: true }))} value="b" onChange={nothing} />);
const cards = () => <div style={{ width: 480 }}><ChoiceCards label="Backup" value="b" onChange={nothing}
  options={THREE.map(o => ({ ...o, preview: <div style={{ height: 48 }} /> }))} /></div>;
add('choicecards.plain', ['rest', 'hover'], cards, { root: '.choice-cards', target: '.choice-card-button' });
add('choicecards.plain', ['focus'], cards, { root: '.choice-cards', target: '.choice-card-button[data-selected]' });
const tabs = () => <div style={{ width: 400 }}><TabBar tabs={TABS} value="a" onChange={nothing} label="Account" /></div>;
add('tabs.plain', ['rest', 'hover'], tabs, { root: '.tab-bar', target: '.tab-bar-tab:nth-child(2)' });
add('tabs.plain', ['focus'], tabs, { root: '.tab-bar', target: '.tab-bar-tab[data-selected]' });

const Words = ({ children }) => <SettingsViewProvider t={useT()}>{children}</SettingsViewProvider>;
add('chip.tag', ['rest'], () => <Words><div style={{ width: 400 }}><TagChipsView tags={[{ id: '1', name: 'Receipts' }]} /></div></Words>, { root: '.local-mail-label' });
add('chip.removable', ['rest'], () => <Words><div style={{ width: 400 }}><TagChipsView tags={[{ id: '1', name: 'Receipts' }]} onRemove={nothing} /></div></Words>, { root: '.local-mail-label' });
add('chip.color', ['rest'], () => <Words><div style={{ width: 400 }}><TagChipsView tags={[{ id: '1', name: 'Receipts', color: '#62d8ae' }]} /></div></Words>, { root: '.local-mail-label' });
add('chip.field', ['rest', 'focus'], () => <div className="view-editor" style={{ width: 360 }}><TypeaheadChips label="Senders" value="" onChange={nothing} options={[]} onPick={nothing}
  chips={[{ key: 'a', label: 'ona@example.com' }]} onRemove={nothing} placeholder="Add one" /></div>, { root: '.typeahead-chip', target: '.typeahead-chip' });

for (const percent of [0, 40, 100]) add(`progressbar.${percent}`, ['rest'], () => <div style={{ width: 240 }}>
  <div role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100} aria-label="Backup" className="h-1.5 rounded-full bg-mail-border overflow-hidden">
    <div className="h-1.5 rounded-full bg-mail-accent transition-all" style={{ width: `${percent}%` }} /></div></div>, { root: '[role=progressbar]' });
add('progressring.25', ['rest'], () => <ProgressRing value={0.25} size={16} label="Download" />);
add('progressring.60', ['rest'], () => <ProgressRing value={0.6} size={24} label="Download" />);
add('progressring.unknown', ['rest'], () => <ProgressRing size={16} label="Download" />);
add('spinner.plain', ['rest'], () => <Loader size={14} className="animate-spin text-mail-accent-text" />);
add('avatar.tint', ['rest'], () => <Avatar name="Ona" />);
add('avatar.accent', ['rest'], () => <Avatar name="Ona" tint={false} />);
add('avatar.small', ['rest'], () => <Avatar name="Ona" size={24} />);
add('badge.thread', ['rest'], () => <CompactThreadCount count={12} />);
add('badge.unread', ['rest'], () => <div style={{ display: 'flex' }}><span className="sidebar-unread-count">12</span></div>, { root: '.sidebar-unread-count' });
const row = more => <div style={{ width: 640 }}><SettingRow label="Backup" description="Copies every mail to your drive." {...more}>{more.children}</SettingRow></div>;
add('settingrow.switch', ['rest'], () => row({ children: <ToggleSwitch active onClick={nothing} /> }), { root: '.setting-row' });
add('settingrow.select', ['rest'], () => row({ children: <Button>Choose a folder</Button> }), { root: '.setting-row' });

// What lies over the window.
const MENU = () => <Popover open onClose={nothing} role="menu" aria-label="Message" style={{ top: 120, left: 200 }}>
  <MenuItem onClick={nothing}><Archive size={14} />Archive</MenuItem>
  <MenuItem onClick={nothing} disabled><Star size={14} />Star</MenuItem>
  <div role="separator" className="my-1 border-t border-mail-border" />
  <MenuItem onClick={nothing} tone="danger"><Trash2 size={14} />Delete</MenuItem>
</Popover>;
add('menu.plain', ['rest'], () => <MENU />, { root: '.review-panel' });
add('menu.item', ['rest', 'hover'], () => <MENU />, { root: '.review-menu-item', target: '.review-menu-item' });
add('menu.danger', ['rest', 'hover'], () => <MENU />, { root: '.review-menu-item:last-child', target: '.review-menu-item:last-child' });
add('popover.info', ['rest', 'hover'], () => <InfoPopover label="About backups">Copies stay on your drive.</InfoPopover>, { target: '.review-info' });
add('popover.info', ['open'], () => <InfoPopover label="About backups">Copies stay on your drive.</InfoPopover>, { root: '.review-popover', target: '.review-info' });
add('tooltip.plain', ['rest'], () => <TooltipTrigger isOpen><AriaButton style={{ margin: 100 }}>Archive</AriaButton><Tooltip className="ios-tooltip">Archive this mail</Tooltip></TooltipTrigger>, { root: '.ios-tooltip' });
add('dialog.plain', ['rest'], () => <Dialog open onClose={nothing} title="Rename folder" description="Mail in it stays where it is."
  footer={<><Button onClick={nothing}>Cancel</Button><Button variant="primary">Rename</Button></>} />, { root: '.mail-dialog', act: 'blur' });
add('dialog.scrim', ['rest'], () => <Dialog open onClose={nothing} title="Rename folder" />, { root: '[data-backdrop]', act: 'blur' });
const confirm = destructive => <ConfirmDialog isOpen onClose={nothing} onConfirm={nothing} title="Delete this mail?" description="It is gone from the server too." confirmLabel="Delete" destructive={destructive} />;
add('alert.plain', ['rest'], () => confirm(false), { root: '.mail-dialog', act: 'blur' });
add('alert.danger', ['rest'], () => confirm(true), { root: '.mail-dialog', act: 'blur' });
for (const type of ['error', 'success', 'info', 'warning'])
  add(`toast.${type}`, ['rest'], () => <Toast message="Backup is done" type={type} duration={0} onClose={nothing} />, { root: '[data-capture-exclude]' });
add('toast.undo', ['rest'], () => <ToastShell position="bottom-center" className="flex items-center gap-3 px-4 py-2.5"><span className="text-sm text-mail-text">Archived</span>
  <Button variant="ghost" size="sm"><Undo2 size={14} />Undo</Button></ToastShell>, { root: '[data-capture-exclude]' });
const tray = (status, more) => { useSettingsStore.setState({ changeServerAccountId: null, activeRestore: { status, email: 'ona@example.com', account_id: 'a', uploaded_emails: 120, skipped_emails: 3, ...more } }); return <RestoreTray />; };
add('tray.running', ['rest'], () => tray('running', { current_folder: 'INBOX' }), { root: '[data-testid^=restore-bubble]' });
add('tray.done', ['rest'], () => tray('completed'), { root: '[data-testid^=restore-bubble]' });
add('tray.failed', ['rest'], () => tray('failed'), { root: '[data-testid^=restore-bubble]' });

MotionGlobalConfig.skipAnimations = true;
const Place = ({ inside, children }) => inside === 'settings' ? <div className="settings-window" style={{ width: 720, height: 640, padding: 20 }}>{children}</div>
  : inside === 'search' ? <div className="mail-list" style={{ width: 440 }}><div id="mail-search-panel"><div className="mail-search"><form>{children}</form></div></div></div>
    : children;
let set;
function Page() {
  const [key, setKey] = useState(null);
  set = setKey;
  return <MotionConfig reducedMotion="never"><div key={key} style={{ position: 'absolute', left: 80, top: 80 }}>{key && <Place inside={cases[key].inside}>
    <div data-case={key} style={{ width: 'max-content' }}>{cases[key].draw()}</div></Place>}</div></MotionConfig>;
}
createRoot(document.getElementById('root')).render(<Page />);
window.keys = () => Object.keys(cases);
window.show = key => {
  flushSync(() => set(null));
  flushSync(() => set(key));
  const { act, root, target } = cases[key] || {};
  return { act, root: root || '[data-case] > *', target };
};
// One movement at a time: window.move(name) sets its start, window.go() lets it run. `read` lists what to follow.
const moves = {
  'dialog.open': { draw: on => on && <Dialog open onClose={nothing} title="Rename folder" />, root: '.mail-dialog', read: ['opacity', 'scale'] },
  'scrim.open': { draw: on => on && <Dialog open onClose={nothing} title="Rename folder" />, root: '[data-backdrop]', read: ['opacity'] },
  'toast.enter': { draw: on => <AnimatePresence>{on && <ToastShell position="bottom-center">Archived</ToastShell>}</AnimatePresence>, root: '[data-capture-exclude]', read: ['opacity', 'y'] },
  'toast.leave': { draw: on => <AnimatePresence initial={false}>{!on && <ToastShell position="bottom-center">Archived</ToastShell>}</AnimatePresence>, root: '[data-capture-exclude]', read: ['opacity', 'y'] },
  'tray.enter': { draw: on => on && tray('running', {}), root: '[data-testid^=restore-bubble]', read: ['opacity', 'y'] },
  'switch.on': { draw: on => <ToggleSwitch label="Sounds" active={on} onClick={nothing} />, root: '.toggle-switch', pseudo: '::after', read: ['x'] },
  'progressring.fill': { draw: on => <ProgressRing value={on ? 1 : 0} label="Download" />, root: '[data-arc]', read: ['strokeDasharray'] },
  'progressbar.fill': { draw: on => <div style={{ width: 200 }}><div className="h-1.5 rounded-full bg-mail-accent transition-all" style={{ width: on ? '100%' : '0%' }} /></div>, root: '.h-1\\.5', read: ['width'] },
};
window.moves = () => Object.keys(moves);
window.move = name => {
  MotionGlobalConfig.skipAnimations = false;
  flushSync(() => set(null));
  cases['move'] = { draw: () => <Mover draw={moves[name].draw} /> };
  flushSync(() => set('move'));
  const { root, pseudo, read } = moves[name];
  return { root, pseudo, read };
};
function Mover({ draw }) {
  const [on, setOn] = useState(false);
  window.go = () => flushSync(() => setOn(true));
  return draw(on);
}
window.look = (theme, palette) => Object.assign(document.documentElement.dataset, { theme, palette });
