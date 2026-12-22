import { useEffect } from 'react';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import { usePrivacyStore, isPrivacyMasking } from '../../stores/privacyStore';
import { setWindowTitle } from '../../utils/setWindowTitle';

// A detached compose window carries its subject as the native title, so the
// Window menu and Mission Control tell several drafts apart. Privacy mode
// keeps the subject out of the title bar (it would leak unmasked there).
export function useDetachedWindowTitle(detached, subject, fallback) {
  const masking = usePrivacyStore(isPrivacyMasking);
  const trimmed = typeof subject === 'string' ? subject.trim() : '';
  const title = !masking && trimmed ? trimmed : fallback;
  useEffect(() => {
    if (!detached || !title) return;
    try {
      void setWindowTitle(getCurrentWebviewWindow(), title).catch(() => {});
    } catch { /* outside Tauri: no native window to title */ }
  }, [detached, title]);
}
