import React from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';

/**
 * A sidebar section's heading that folds the section (desktop's Views heading, SidebarViews.jsx,
 * and the phone drawer's, FolderDrawer.jsx): the chevron and the title are one button, so a heading
 * that does nothing never sits beside a separate chevron. Pure props, no store: each side keeps the
 * fold where it keeps its state. `rest` carries the test hooks (`data-testid`, `data-mv-...`).
 */
export function SectionFold({ label, folded, onToggle, className, size = 12, as: Heading = 'h2', ...rest }) {
  const Chevron = folded ? ChevronRight : ChevronDown;
  return (
    <button type="button" className={className} aria-expanded={!folded} onClick={onToggle} {...rest}>
      <Chevron size={size} aria-hidden="true" />
      <Heading>{label}</Heading>
    </button>
  );
}
