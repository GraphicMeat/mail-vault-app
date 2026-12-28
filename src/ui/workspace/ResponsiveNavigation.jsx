import { DuoBar } from '../mail/DuoBar.jsx';
import { FoldersIcon } from '../mail/FoldersIcon.jsx';
import { useSettingsStore } from '../../stores/settingsStore';
import { registerPopoverLayer } from '../../hooks/useDialogA11y';
const brand = 'MailVault';
import { useNarrow, useFoldSplit, useFoldable } from './useNarrow';
import React, { cloneElement, useEffect, useRef, useState } from 'react';
import { BottomSheet } from './BottomSheet';
import { Button, ToggleButton, Dialog, Modal, ModalOverlay, Toolbar } from 'react-aria-components';
import { Check, ChevronLeft, Settings, Edit } from 'lucide-react';
import { useT } from '../../i18n';
import { useMailStore } from '../../stores/mailStore';
import { useMailLoading } from '../../hooks/useMailLoading';
import { RefreshIcon } from '../../components/RefreshIcon';
import { PortalHost } from '../../components/ui/PortalHost';
import { useLifecycleStore } from '../../stores/lifecycleStore';
import './responsive.css';

function MobileNavigation({ children, duoReply, overlay, ...props }) {
  const duo = useFoldable();
  const chat = useSettingsStore(s => s.viewStyle === 'chat');
  const t = useT();
  const [open, setOpen] = useState(false);
  const [drawerBody, setDrawerBody] = useState(null);
  const reading = useMailStore((s) => !!(s.selectedEmail || s.selectedThread));
  // Turns while a refresh runs, as the sidebar's button does.
  const spinning = useMailLoading();
  const note = useLifecycleStore((s) => !!s.openId || s.peek != null || s.quizOpen);
  const { onCompose, onOpenSettings, insightsOpen, notesOpen, contactsOpen } = children.props;
  const splitMail = useFoldSplit();
  const showBack = !splitMail && (reading || note) && !insightsOpen && !notesOpen && !contactsOpen;
  const back = () => {
    if (!window.dispatchEvent(new Event('mail:back', { cancelable: true }))) return;
    useLifecycleStore.getState().close();
    useMailStore.getState().closeEmail();
    requestAnimationFrame(() =>
      document.querySelector('.ios-row[tabindex="0"]')?.focus({ preventScroll: true }),
    );
  };
  const dismiss = () => setOpen(false);
  const actions = { onDismissDrawer: dismiss };
  for (const [name, fn] of Object.entries(children.props)) {
    // Report a bug opens over the drawer (`overlay`), so closing it lands back in the same place.
    if (overlay && name === 'onReportBug') continue;
    if (name.startsWith('on') && typeof fn === 'function') {
      actions[name] = (...args) => {
        dismiss();
        return fn(...args);
      };
    }
  }
  useEffect(() => {
    if (!open) return;
    return useMailStore.subscribe((next, prev) => {
      if (
        next.activeAccountId !== prev.activeAccountId ||
        next.activeMailbox !== prev.activeMailbox ||
        next.unifiedGroup !== prev.unifiedGroup
      )
        dismiss();
    });
  }, [open]);
  return (
    <div {...props} className="compact-navigation">
      {duo && !insightsOpen && !notesOpen && !contactsOpen && !note && !chat ? (
        <DuoBar onCompose={onCompose} onOpenSettings={onOpenSettings} duoReply={duoReply} splitMail={splitMail}
          back={back} spinning={spinning} open={open} showFolders={() => setOpen(true)} />
      ) : (
        <Toolbar aria-label={t('workspace.messages')} className="compact-actions" data-fold-slot="corner">
          {showBack && (
            <Button data-nav-back="" aria-label={t('common.back')} onPress={back}>
              <ChevronLeft />
            </Button>
          )}
          <Button
            aria-label={t('sidebar.folderTabs')}
            aria-haspopup="dialog"
            aria-expanded={open}
            onPress={() => setOpen(true)}
          >
            <FoldersIcon />
          </Button>
          <span className="compact-brand">
            <span>{brand.slice(0, 4)}</span>{brand.slice(4)}
          </span>
          <Button
            aria-label={t('sidebar.refreshEmails')}
            onPress={() => useMailStore.getState().refreshCurrentView()}
          >
            <RefreshIcon spinning={spinning} />
          </Button>
          <Button aria-label={t('sidebar.settings')} onPress={() => onOpenSettings()}>
            <Settings />
          </Button>
          <Button
            className="compact-compose"
            data-fold-slot="rail-bottom"
            aria-label={t('sidebar.compose')}
            onPress={() => onCompose()}
          >
            <Edit />
          </Button>
        </Toolbar>
      )}
      <ModalOverlay isOpen={open} onOpenChange={setOpen} isDismissable className="compact-scrim">
        <Modal className="compact-drawer">
          <Dialog ref={setDrawerBody} aria-label={t('sidebar.folderTabs')} className="compact-drawer-body">
            <PortalHost.Provider value={drawerBody}>
              {cloneElement(children, actions)}
              {open && overlay && cloneElement(overlay, {
                // The report goes on in compose, which the open drawer would cover.
                onEmail: () => { dismiss(); overlay.props.onEmail(); },
              })}
            </PortalHost.Provider>
          </Dialog>
        </Modal>
      </ModalOverlay>
      {!open && overlay}
    </div>
  );
}
export function CopyFields({ hasRecipients, children }) {
  const t = useT();
  const narrow = useNarrow();
  const [expanded, setExpanded] = useState(false);
  if (!narrow || hasRecipients || expanded) return children;
  return (
    <Button className="compact-copies" onPress={() => setExpanded(true)}>
      + {t('compose.cc').replace(/[:：]$/, '')} / {t('compose.bcc').replace(/[:：]$/, '')}
    </Button>
  );
}

export function ResponsiveNavigation({ children, duoReply, overlay, ...props }) {
  const narrow = useNarrow();
  return narrow ? (
    <MobileNavigation {...props} duoReply={duoReply} overlay={overlay}>{children}</MobileNavigation>
  ) : (
    <><div {...props}>{children}</div>{overlay}</>
  );
}

function SearchSheet({title, confirm, onClose, onConfirm, children}) {
  const t = useT();
  // A layer over a host dialog (compose): its Tab and Escape are the sheet's, not the host's.
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => registerPopoverLayer(() => closeRef.current(), { handlesTab: true }), []);
  return <ModalOverlay isOpen isDismissable onOpenChange={open=>{if(!open)onClose()}} className="filter-scrim">
    <BottomSheet onClose={onClose}>
      <Dialog data-filter-sheet="" aria-label={title} className="filter-dialog">
        <header data-mv-sheet-handle=""><h2>{title}</h2><Button onPress={onClose}>{t('common.close')}</Button></header>
        <div className="filter-fields">{children}</div>
        {confirm && <Button className="filter-apply" onPress={onConfirm}>{confirm}</Button>}
      </Dialog>
    </BottomSheet>
  </ModalOverlay>
}

// A panel that hangs from a button on a wide window (`panel`) is a bottom sheet
// on a phone, holding the same controls (`children`) and its own buttons
// (`confirm` names the one that applies them, `onConfirm` runs it).
export function PanelSheet({title,panel,onClose,confirm,onConfirm,children}) {
  if(!useNarrow())return panel;
  return <SearchSheet title={title} confirm={confirm} onConfirm={onConfirm} onClose={onClose}>{children}</SearchSheet>;
}

export function FilterSheet({children,dropdown,onClose,onSearch}) {
  const t=useT();
  if(!useNarrow())return dropdown;
  return <SearchSheet title={t('search.searchFilters')} confirm={t('search.search')}
    onClose={onClose} onConfirm={()=>{onClose();onSearch()}}>{children}</SearchSheet>;
}

export function OperatorSheet({operators,onClose,onApply}) {
  const t = useT();
  const [picked,setPicked] = useState([]);
  return <SearchSheet title={t('search.operators.title')} confirm={t('list.hideViewMailOk')}
    onClose={onClose} onConfirm={()=>picked.length ? onApply(picked.join(' ')) : onClose()}>
    <div data-testid="search-operators-panel">
      <p className="text-sm text-mail-text-muted mb-3">{t('search.operators.intro')}</p>
      {operators.map(({id,example}) => <ToggleButton key={id} className="operator-choice"
        isSelected={picked.includes(example)}
        onChange={on=>setPicked(prev=>on ? [...prev, example] : prev.filter(value=>value!==example))}>
        <code>{example}</code><span>{t(`search.operators.${id}`)}</span>
        {picked.includes(example) && <Check size={18} aria-hidden/>}
      </ToggleButton>)}
    </div>
  </SearchSheet>;
}
