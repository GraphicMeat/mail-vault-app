import React from 'react';
import { useIsPresent } from 'framer-motion';

/** Tells an open composer (`as`) that it was closed and is only fading out (`leaving`): it takes no
 *  more presses then, and the page under it is back (preview/phone.css, styles/fold.css). A direct
 *  child of AnimatePresence. */
export function ComposeLayer({ as: Letter, ...props }) {
  return <Letter {...props} leaving={!useIsPresent()} />;
}
