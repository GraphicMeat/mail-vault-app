import React, { useContext, useEffect } from 'react';
import { Popover as AriaPopover, OverlayTriggerStateContext } from 'react-aria-components';
import { registerPopoverLayer } from '../../hooks/useDialogA11y';

// Register only while portal content is mounted. Otherwise the desktop
// dialog's capture listener closes Settings together with the dropdown.
function Layer({ state }) {
  useEffect(
    // A closing popover can stay mounted: it must not take the Escape of a dialog opened over it.
    () => (state?.isOpen ? registerPopoverLayer(() => state.close(), { handlesTab: true }) : undefined),
    [state],
  );
  return null;
}
export function Popover({ children, ...props }) {
  const state = useContext(OverlayTriggerStateContext);
  return (
    <AriaPopover {...props}>
      <Layer state={state} />
      {children}
    </AriaPopover>
  );
}
