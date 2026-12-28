import { useEffect, useState } from 'react';

/**
 * Whether a compose window asks before it closes. Its bubble's X (`closeAsked`) always asks, and
 * then only the question comes up: the window behind it is `unseen`, and Cancel minimizes it again.
 */
export function useDiscardQuestion({ closeAsked, leaving, minimize }) {
  const [showDiscardDialog, setShowDiscardDialog] = useState(false);
  const [unseen, setUnseen] = useState(closeAsked);
  // Pressed while the window still slid away, `leaving` ends and nothing mounts.
  useEffect(() => {
    if (leaving) return;
    setUnseen(closeAsked);
    if (closeAsked) setShowDiscardDialog(true);
  }, [leaving]); // eslint-disable-line react-hooks/exhaustive-deps
  const cancelDiscard = () => {
    setShowDiscardDialog(false);
    if (unseen) minimize();
  };
  return { showDiscardDialog, setShowDiscardDialog, cancelDiscard, unseen, setUnseen };
}
