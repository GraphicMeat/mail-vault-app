// Shake to undo. The shells say when the phone was shaken (`mv-shake`: Shake.swift on iOS, which has
// a gesture for it, ShakeDetector.kt on Android, which has none). What it takes back is what the
// Undo on screen would. While typing or in a new message it is left to the system, whose own shake
// undoes text (iOS).
import { haptic } from '../mobile/haptics';
import { undoLastAction } from '../services/workflows/messageMutations';
import { useMailStore } from '../stores/mailStore';
import { useFocusStore } from '../stores/focusStore';
import { isEditableField } from '../utils/escapeAction';
import { layerOpen } from '../utils/openLayer';

async function undo() {
  // The message about to go out has the Undo on screen (UndoToast.jsx stands back for it).
  const send = useMailStore.getState().pendingSend && document.querySelector('[data-testid=undo-send-btn]');
  if (send) send.click();
  if (send || await undoLastAction()) haptic.impact('light');
}

/** Returns the function that stops it. */
export function watchShake() {
  const shaken = (event) => {
    if (isEditableField(document.activeElement) || layerOpen()) return;
    // Ours, also with nothing to undo: iOS would offer to undo what was typed in a field long left.
    event.preventDefault();
    if (!useFocusStore.getState().endsAt) void undo();
  };
  window.addEventListener('mv-shake', shaken);
  return () => window.removeEventListener('mv-shake', shaken);
}
