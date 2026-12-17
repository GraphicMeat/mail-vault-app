import React from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';

/** The fold chevron's size: desktop's sidebar, and the phone's drawer and switcher (44pt rows). */
export const FOLD_SIZE = 14;
export const PHONE_FOLD_SIZE = 16;

/**
 * The one fold chevron of the sidebar, desktop's and the phone's: a section heading's
 * (SectionFold), an account's and a group's (FoldChevron, the phone's GroupRow and AccountSection)
 * draw this, so they never drift apart in size. Down while open, right while folded.
 */
export function FoldGlyph({ folded, size = FOLD_SIZE, className }) {
  const Chevron = folded ? ChevronRight : ChevronDown;
  return <Chevron size={size} className={className} aria-hidden="true" />;
}
