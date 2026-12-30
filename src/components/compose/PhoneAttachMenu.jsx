import React, { useState } from 'react';
import { Image as ImageIcon, Paperclip } from 'lucide-react';
import { MenuItem, Popover } from '../ui/Popover';
import { useT } from '../../i18n/index.js';

/** The phone's photos and its files are two pickers: the paperclip asks which. */
export function usePhoneAttach({ setAttachments, setError }) {
  const t = useT();
  const [at, setAt] = useState(null); // where the menu hangs
  const openAttachMenu = (event) => {
    const rect = event?.currentTarget?.getBoundingClientRect?.() ?? { left: 16, top: window.innerHeight / 2 };
    setAt({ left: rect.left, bottom: window.innerHeight - rect.top + 4 });
  };
  const pick = async (kind) => {
    setAt(null);
    try {
      const files = await (await import('../../preview/compose')).pickAttachments(kind);
      if (files.length) setAttachments(previous => [...previous, ...files]);
    } catch (error) { setError(error.message); }
  };
  const attachMenu = (
    <Popover open={!!at} onClose={() => setAt(null)} role="menu" data-testid="compose-attach-menu" style={at ?? undefined}>
      <MenuItem onClick={() => pick('photos')}><ImageIcon size={14} />{t('mobile.compose.pickPhotos')}</MenuItem>
      <MenuItem onClick={() => pick('files')}><Paperclip size={14} />{t('mobile.compose.pickFiles')}</MenuItem>
    </Popover>
  );
  return { openAttachMenu, attachMenu };
}
