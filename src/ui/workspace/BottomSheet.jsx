import React, { useRef } from 'react';
import { Modal } from 'react-aria-components';
import { useSheetDrag } from '../../mobile/gestures/useSheetDrag.js';

/** The phone's bottom sheet over a scrim: dragged down by its header, it closes. */
export function BottomSheet({ onClose, children }) {
  const panel = useRef(null);
  useSheetDrag(panel, { kind: 'sheet', onClose });
  return <Modal ref={panel} className="filter-sheet" data-fold-slot="sheet">{children}</Modal>;
}
