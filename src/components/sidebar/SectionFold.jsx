import React from 'react';
import { FoldGlyph, FOLD_SIZE } from './FoldGlyph';

/**
 * A sidebar section's heading that folds the section (desktop's Views heading, SidebarViews.jsx,
 * and the phone drawer's Views and Folders, FolderDrawer.jsx): the chevron and the title are one
 * button, so a heading that does nothing never sits beside a separate chevron. Its chevron is the
 * account and group rows' (FoldGlyph), at the platform's `size`. Pure props, no store: each side
 * keeps the fold where it keeps its state. `rest` carries the test hooks (`data-testid`, `data-mv-...`).
 */
export function SectionFold({ label, folded, onToggle, className, size = FOLD_SIZE, as: Heading = 'h2', ...rest }) {
  return (
    <button type="button" className={className} aria-expanded={!folded} onClick={onToggle} {...rest}>
      <FoldGlyph folded={folded} size={size} />
      <Heading>{label}</Heading>
    </button>
  );
}
