import { useNarrow } from '../workspace/useNarrow';
import { BottomSheet } from '../workspace/BottomSheet';
import React, { useState } from 'react';
import { Button, Dialog, ModalOverlay } from 'react-aria-components';
import { ChevronUp, Users } from 'lucide-react';
import { useT } from '../../i18n';

export function usePhone() {
  const narrow = useNarrow();
  const { controls, phonePreview } = document.documentElement.dataset;
  // A phone remains a phone when rotated, even when its width exceeds the tablet breakpoint.
  const handset = phonePreview !== undefined && navigator.maxTouchPoints > 0 &&
    Math.min(screen.width, screen.height) <= 500;
  return controls === 'aria' && (narrow || handset);
}

function Picker({ title, label, icon: Icon, children, kind }) {
  const [open, setOpen] = useState(false);
  const t = useT();
  return (
    <>
      <Button
        className={'settings-picker ' + kind}
        onPress={() => setOpen(true)}
        aria-haspopup="dialog"
        aria-expanded={open}
      >
        <Icon size={18} />
        <span>{label}</span>
        <ChevronUp size={18} />
      </Button>
      <ModalOverlay
        className="filter-scrim settings-scrim"
        isOpen={open}
        isDismissable
        onOpenChange={setOpen}
      >
        <BottomSheet onClose={() => setOpen(false)}>
          <Dialog className="filter-dialog settings-sheet" aria-label={title}>
            <header data-mv-sheet-handle="">
              <h2>{title}</h2>
              <Button onPress={() => setOpen(false)}>{t('common.close')}</Button>
            </header>
            {children(() => setOpen(false))}
          </Dialog>
        </BottomSheet>
      </ModalOverlay>
    </>
  );
}

export function FeaturePicker({ children, onSelect, label }) {
  const t = useT();
  if (!usePhone()) return children(onSelect);
  return (
    <Picker title={t('settings.accounts.accounts')} label={label} icon={Users} kind="account-picker">
      {close => children(id => {
        close();
        onSelect(id);
      })}
    </Picker>
  );
}
