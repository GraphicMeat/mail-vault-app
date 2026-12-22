import React from 'react';
import { Menu } from 'lucide-react';
import { useFoldable } from '../workspace/useNarrow';

export function SidebarIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      aria-hidden
    >
      <rect x="2" y="4" width="20" height="16" rx="3.5" />
      <path d="M9 4v16M5 8h1.3M5 11h1.3M5 14h1.3" />
    </svg>
  );
}

/** The glyph of the button that shows the folders, and of the one in them that puts them away. */
export function FoldersIcon() {
  return useFoldable() ? <SidebarIcon /> : <Menu size={20} aria-hidden />;
}
