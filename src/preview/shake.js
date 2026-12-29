// Shake to undo. The shells say when the phone was shaken (`mv-shake`: Shake.swift on iOS, which has
// a gesture for it, ShakeDetector.kt on Android, which has none). It asks first, as the system does,
// then takes back what the Undo on screen would. While typing or in a new message it is left to the
// system, whose own shake undoes text (iOS).
import { createElement, useEffect } from 'react';
import { Undo2 } from 'lucide-react';
import { create } from 'zustand';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { useT } from '../i18n';
import { haptic } from '../mobile/haptics';
import { useFocusStore } from '../stores/focusStore';
import { useMailStore } from '../stores/mailStore';
import { isEditableField } from '../utils/escapeAction';
import { layerOpen } from '../utils/openLayer';

// The pending send or the undo slot the question is about: gone from the store, so is the question.
const useAsked = create(() => ({ about: null }));
const close = () => useAsked.setState({ about: null });
// The message about to go out has the Undo on screen (UndoToast.jsx stands back for it).
const last = (s) => s.pendingSend || (s.undo?.canUndo ? s.undo : null);

/** Returns the function that stops it. */
export function watchShake() {
  const shaken = (event) => {
    const asking = useMailStore.getState().undoAsking;
    if (!asking && (isEditableField(document.activeElement) || layerOpen())) return;
    // Ours, also with nothing to undo: iOS would offer to undo what was typed in a field long left.
    event.preventDefault();
    const about = last(useMailStore.getState());
    if (asking || !about || useFocusStore.getState().endsAt) return;
    haptic.impact('medium');
    useAsked.setState({ about });
  };
  window.addEventListener('mv-shake', shaken);
  return () => window.removeEventListener('mv-shake', shaken);
}

export function ShakeUndo() {
  const t = useT();
  const about = useAsked(s => s.about);
  const send = useMailStore(s => s.pendingSend);
  const open = useMailStore(s => !!about && last(s) === about);
  // A delete or move waits for the answer (workspace.js `hold`).
  useEffect(() => {
    useMailStore.setState({ undoAsking: open });
    if (!open) close();
  }, [open]);
  const undo = () => {
    close();
    if (about === send) document.querySelector('[data-testid=undo-send-btn]')?.click();
    else void useMailStore.getState().runUndo();
  };
  return createElement(ConfirmDialog, {
    isOpen: open, onClose: close, onConfirm: undo,
    icon: createElement(Undo2, { size: 20, className: 'text-mail-accent-text', 'aria-hidden': true }),
    title: t('undo.action'),
    description: open && (about === send ? t('mobile.undoSend.sending') : t(about.labelKey, about.labelParams)),
    confirmLabel: t('undo.action'), cancelLabel: t('common.cancel'),
  });
}
