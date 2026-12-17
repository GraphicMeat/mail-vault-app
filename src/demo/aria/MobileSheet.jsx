import React, { useRef } from 'react';
import { ModalOverlay, Modal, Dialog } from 'react-aria-components';
import { useSheetDrag } from '../../mobile/gestures/useSheetDrag';

export default function MobileSheet({
  kind = 'sheet',
  label,
  onClose,
  still,
  className = '',
  children,
}) {
  const panel = useRef(null);
  useSheetDrag(panel, { kind, onClose });
  return (
    <ModalOverlay
      isOpen
      isDismissable
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      className={`mv-overlay mv-overlay--${kind}${still ? ' mv-overlay--still' : ''}`}
    >
      <Modal ref={panel} className={`mv-${kind} ${className}`}>
        <Dialog aria-label={label} className="mobile-dialog">
          {children}
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}
