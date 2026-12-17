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
  return (
    <ToastRegion queue={queue} className="review-notices">
      {({ toast }) => (
        <Toast toast={toast} className={className} {...props}>
          <ToastContent className="review-notice-body">{children}</ToastContent>
        </Toast>
      )}
    </ToastRegion>
  );
}
