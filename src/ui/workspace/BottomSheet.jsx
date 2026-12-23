import React, { useRef } from 'react';
import { Modal } from 'react-aria-components';
import { useSheetDrag } from '../../mobile/gestures/useSheetDrag.js';

// An open foldable stands it at the side (styles/fold.css): nothing to drag down there.
const atBottom = () => document.documentElement.dataset.fold !== 'open';

/** The phone's bottom sheet over a scrim: dragged down by its header, it closes. */
export function BottomSheet({ onClose, children }) {
  const panel = useRef(null);
  useSheetDrag(panel, { kind: 'sheet', onClose, when: atBottom });
  return <Modal ref={panel} className="filter-sheet" data-fold-slot="sheet">{children}</Modal>;
}
