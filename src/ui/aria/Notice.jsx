import { UNSAFE_PortalProvider as PortalProvider } from 'react-aria/PortalProvider';
import React, { useState } from 'react';
import {
  UNSTABLE_ToastQueue as ToastQueue,
  UNSTABLE_ToastRegion as ToastRegion,
  UNSTABLE_Toast as Toast,
  UNSTABLE_ToastContent as ToastContent,
} from 'react-aria-components';

// Store timers own undo deadlines. Mount one announcement for the lifetime
// of each slot, updating the content without restarting a pending action.
export function Notice({ children, role, className, ...props }) {
  const [queue] = useState(() => {
    const q = new ToastQueue();
    q.add('notice');
    return q;
  });
  // ToastRegion normally portals to body. The dock already chose a host, so
  // keep its message, controls and animated background in the same card.
  const [host, setHost] = useState(null);
  return (
    <div ref={setHost} className="review-notices">
      {host && (
        <PortalProvider getContainer={() => host}>
          <ToastRegion queue={queue} className="review-notices">
            {({ toast }) => (
              <Toast toast={toast} className={className ?? 'review-notices'} {...props}>
                <ToastContent className="review-notice-body">
                  <PortalProvider getContainer={null}>{children}</PortalProvider>
                </ToastContent>
              </Toast>
            )}
          </ToastRegion>
        </PortalProvider>
      )}
    </div>
  );
}
