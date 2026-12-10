// Desktop's one-time code bubble (CodeBubble.jsx) in the phone viewer: the code the engine read out
// of the mail (`code` on the body reply, core's verification_code.rs) with one tap to copy it.
import React, { useEffect, useRef, useState } from 'react';
import { KeyRound } from 'lucide-react';
import { useT } from './i18n.js';
import { Button } from '../components/ui/Button.jsx';
import { CODE_FONT } from '../utils/codeLook.js';
import { haptic } from './haptics.js';

export default function CodeChip({ code }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const timer = useRef(null);
  useEffect(() => () => clearTimeout(timer.current), []);
  if (typeof code !== 'string' || !code) return null;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      haptic.notify('success');
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 2000);
    } catch { /* the clipboard refused: nothing to say beyond the code on screen */ }
  };
  return (
    <div className="mv-viewer__images mv-code" data-mv-code role="status">
      <KeyRound size={16} aria-hidden="true" focusable="false" />
      <span className="mv-code__value" style={{ fontFamily: CODE_FONT }}>{code}</span>
      <Button variant="link" size="touch" className="flex-none" aria-label={`${t('codeBubble.copy')} ${code}`} onClick={copy}>
        {copied ? t('codeBubble.copied') : t('codeBubble.copy')}
      </Button>
    </div>
  );
}
