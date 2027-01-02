// MailVault's real overlays, one state at a time: /gallery?state=menu&theme=dark&palette=blue
import React, { useRef, useState, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { AnimatePresence, motion } from 'framer-motion';
import { AlertTriangle, Archive, Check, Folder, Loader, Mail, Pencil, Shield, Trash2, Undo2, X } from 'lucide-react';
import { Tooltip, TooltipTrigger, Button as AriaButton } from 'react-aria-components';
import '../styles/index.css';
import '../ui/mail/index.css';
import '../styles/sidebar-navigation.css';
import { Popover, MenuItem } from '../components/ui/Popover.jsx';
import { Combobox } from '../components/ui/Combobox.jsx';
import { InfoPopover } from '../components/ui/InfoPopover.jsx';
import { Dialog } from '../components/ui/Dialog.jsx';
import { Button } from '../components/ui/Button.jsx';
import { ConfirmDialog } from '../components/ConfirmDialog.jsx';
import { AppAlerts, installAlerts } from '../components/ui/AppAlerts.js';
import { ToastDockHost, DockSlot } from '../components/ui/ToastDock.jsx';
import { ToastShell } from '../components/ui/ToastShell.jsx';
import { Toast } from '../components/Toast.jsx';

const ask = new URLSearchParams(location.search);
const state = ask.get('state') || '';
document.documentElement.dataset.theme = ask.get('theme') || 'light';
document.documentElement.dataset.palette = ask.get('palette') || 'blue';
const none = () => {};
const words = 'The quick note about the harbor walk, with the times and the place to meet.';

function Menu({ at, children }) {
  const [open, setOpen] = useState(true);
  return <Popover open={open} onClose={() => setOpen(false)} style={at} role="menu" data-testid="part">{children}</Popover>;
}
const items = () => <>
  <MenuItem onClick={none}><Archive size={14} />Archive</MenuItem>
  <MenuItem onClick={none}><Pencil size={14} />Rename folder</MenuItem>
  <MenuItem disabled onClick={none}><Folder size={14} />Move folder</MenuItem>
  <div className="sidebar-menu-separator" role="separator" />
  <MenuItem onClick={none} role="menuitemcheckbox" aria-checked><Shield size={14} />Privacy mode</MenuItem>
  <MenuItem onClick={none}>No icon here</MenuItem>
  <MenuItem tone="danger" onClick={none}><Trash2 size={14} />Delete folder</MenuItem>
</>;
const cities = ['Amsterdam', 'Berlin', 'Copenhagen', 'Dublin', 'Edinburgh', 'Florence', 'Geneva', 'Helsinki', 'Istanbul', 'Kaunas', 'Lisbon', 'Madrid']
  .map((label, i) => ({ value: label, label, detail: i % 4 === 1 ? 'Europe/' + label : undefined }));

function Choice({ top }) {
  const [v, set] = useState('Copenhagen');
  return <div style={{ position: 'fixed', left: 200, top, width: 280 }}>
    <Combobox options={cities} value={v} onChange={set} ariaLabel="City" testId="face" className="w-full" /></div>;
}
function Select({ top, many }) {
  const [v, set] = useState(many ? 'Copenhagen' : 'b');
  return <div style={{ position: 'fixed', left: 200, top }}>
    <select data-testid="face" aria-label="Show" value={v} onChange={(e) => set(e.target.value)}>
      {(many ? cities.map((c) => [c.label, c.label]) : [['a', 'Everything'], ['b', 'Unread only'], ['c', 'With files']]).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
    </select></div>;
}
function Tip({ top }) {
  return <div style={{ position: 'fixed', left: 400, top }}><TooltipTrigger delay={300}>
    <AriaButton data-testid="face">Saved</AriaButton>
    <Tooltip className="ios-tooltip" data-testid="part">Saved in your vault · Also still on the server</Tooltip></TooltipTrigger></div>;
}
function Dialogs({ size, title = true, long, fixed, foot = true }) {
  const [open, setOpen] = useState(true);
  return <Dialog open={open} onClose={() => setOpen(false)} size={size} title={title ? 'Rename folder' : undefined} dismissable={!fixed}
    description="Every letter in it stays where it is." data-testid="part"
    footer={foot && <><Button>Cancel</Button><Button variant="primary">Rename</Button></>}>
    {long ? [...Array(60)].map((_, i) => <p key={i} className="text-sm text-mail-text">{i + 1}. {words}</p>) : <p className="text-sm text-mail-text">{words}</p>}
  </Dialog>;
}
function Nested() {
  return <><Dialogs size="lg" /><ConfirmDialog isOpen onClose={none} onConfirm={none} title="Leave it unsaved?" description="What you typed is lost." destructive confirmLabel="Leave" /></>;
}
function Undo({ position = 'bottom-center' }) {
  return <ToastShell position={position} data-testid="part" className="flex items-center gap-3 px-4 py-2.5">
    <span className="text-sm text-mail-text">Moved 3 letters to Archive</span>
    <Button variant="ghost" size="sm"><Undo2 size={14} />Undo</Button></ToastShell>;
}
// The card of SearchIndexProgress and UndoSendToast: an icon disc, two lines, a bar or an action.
function Tray({ position = 'bottom-right', bad }) {
  return <DockSlot position={position}><div className="pointer-events-auto flex flex-col gap-2">
    <motion.div data-testid="part" initial={{ y: 30, opacity: 0 }} animate={{ y: 0, opacity: 1 }} transition={{ type: 'spring', damping: 25, stiffness: 300 }}
      className={`flex items-start gap-3 px-4 py-3 rounded-xl min-w-[320px] max-w-[420px] border ${bad ? 'bg-mail-danger-tint border-mail-danger/40' : 'bg-mail-surface border-mail-strong'}`}>
      <div data-testid="disc" className={`w-8 h-8 rounded-full flex items-center justify-center flex-shrink-0 ${bad ? 'bg-mail-danger-tint' : 'bg-mail-accent/20'}`}>
        {bad ? <AlertTriangle size={14} className="text-mail-danger" /> : <Mail size={14} className="text-mail-accent-text" />}</div>
      <div className="flex-1 min-w-0"><p className="text-xs font-medium text-mail-text truncate">Harbor walk</p>
        <p className="text-[10px] text-mail-text-muted truncate">To: ona@example.com</p>
        <p className={`text-[11px] mt-0.5 ${bad ? 'text-mail-danger' : 'text-mail-text-muted'}`}>{bad ? 'Could not send' : 'Sending…'}</p></div>
      <button aria-label="Cancel" className="flex-shrink-0 p-1 rounded-md text-mail-text-muted hover:bg-mail-surface-hover hover:text-mail-text transition-colors"><X size={14} /></button>
    </motion.div></div></DockSlot>;
}
// BulkSaveProgress's card.
function Progress() {
  return <DockSlot position="bottom-right"><motion.div initial={{ y: 100, opacity: 0 }} animate={{ y: 0, opacity: 1 }} className="pointer-events-auto">
    <div data-testid="part" className="bg-mail-surface border border-mail-strong rounded-xl overflow-hidden min-w-[300px]">
      <div data-testid="head" className="flex items-center justify-between px-4 py-3 border-b border-mail-border"><div className="flex items-center gap-2">
        <div className="w-6 h-6 bg-mail-accent/20 rounded-full flex items-center justify-center"><Archive size={14} className="text-mail-accent-text" /></div>
        <span className="font-medium text-mail-text text-sm">Saving letters</span></div>
        <Button variant="ghost" size="xs" className="hover:bg-mail-border hover:text-mail-danger">Cancel</Button></div>
      <div className="px-4 py-3"><div className="flex items-center justify-between mb-2"><span className="text-sm text-mail-text-muted">40 of 100 letters</span>
        <span className="text-sm font-medium text-mail-accent-text">40%</span></div>
        <div data-testid="rail" className="h-2 bg-mail-border rounded-full overflow-hidden"><div data-testid="bar" className="h-full rounded-full bg-mail-accent" style={{ width: '40%' }} /></div></div>
    </div></motion.div></DockSlot>;
}
function Said() { useEffect(() => { installAlerts(); window.alert('The folder could not be renamed.\nTry again in a moment.'); }, []); return <AppAlerts />; }

const states = {
  menu: () => <Menu at={{ left: 300, top: 120 }}>{items()}</Menu>,
  'menu.key': () => <Menu at={{ left: 300, top: 120 }}>{items()}</Menu>, 'menu.hover': () => <Menu at={{ left: 300, top: 120 }}>{items()}</Menu>,
  'menu.low': () => <Menu at={{ left: 1200, top: 760 }}>{items()}</Menu>,
  select: () => <Select top={200} />, 'select.low': () => <Select top={780} />, 'select.many': () => <Select top={600} many />,
  combo: () => <Choice top={200} />, 'combo.low': () => <Choice top={800} />,
  info: () => <div style={{ position: 'fixed', left: 400, top: 200 }}><InfoPopover label="About this" data-testid="face"><p>{words} {words}</p></InfoPopover></div>,
  tip: () => <Tip top={300} />, 'tip.high': () => <Tip top={20} />,
  'dialog.sm': () => <Dialogs size="sm" />, 'dialog.md': () => <Dialogs />, 'dialog.lg': () => <Dialogs size="lg" />, 'dialog.xl': () => <Dialogs size="xl" />,
  'dialog.long': () => <Dialogs long />, 'dialog.fixed': () => <Dialogs fixed />, 'dialog.bare': () => <Dialogs title={false} foot={false} />,
  'dialog.nested': Nested,
  confirm: () => <ConfirmDialog isOpen onClose={none} onConfirm={none} title="Archive 12 letters?" description="They stay in your vault and leave the inbox." confirmLabel="Archive" />,
  'confirm.danger': () => <ConfirmDialog isOpen onClose={none} onConfirm={none} destructive title="Delete this folder forever?" description="Its letters go with it. This can not be undone." confirmLabel="Delete" />,
  'confirm.busy': () => <ConfirmDialog isOpen onClose={none} onConfirm={none} destructive loading title="Delete this folder forever?" description="Its letters go with it. This can not be undone." confirmLabel="Delete" />,
  alert: Said,
  'toast.error': () => <Toast message="The letter could not be opened" onClose={none} duration={0} />,
  'toast.success': () => <Toast message="Saved to your vault" type="success" onClose={none} duration={0} />,
  'toast.info': () => <Toast message="A new version is ready" type="info" onClose={none} duration={0} />,
  'toast.warning': () => <Toast message="Your disk is nearly full" type="warning" onClose={none} duration={0} />,
  'toast.undo': () => <Undo />, 'toast.top': () => <Undo position="top-right" />,
  'toast.tray': () => <Tray />, 'toast.tray.bad': () => <Tray bad />, 'toast.progress': () => <Progress />,
  'toast.stack': () => <><Undo /><Tray /><Progress /><Undo position="bottom-left" /></>,
};
const Shown = states[state] || (() => <ul>{Object.keys(states).map((s) => <li key={s}><a href={'?state=' + s}>{s}</a></li>)}</ul>);
window.states = Object.keys(states);
createRoot(document.getElementById('root')).render(<><ToastDockHost /><Shown /></>);
