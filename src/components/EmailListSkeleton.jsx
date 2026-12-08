import React from 'react';

/** The message list's placeholder rows while a folder switch or a view is still loading. */
export function EmailListSkeleton({ rowHeight }) {
  return (
    <div data-testid="email-list-skeleton" className="flex flex-col">
      {Array.from({ length: 12 }, (_, i) => (
        <div key={i} style={{ height: rowHeight }} className="flex items-center gap-3 px-4 border-b border-mail-border animate-pulse">
          <div className="w-4 h-4 rounded bg-mail-border/50" />
          <div className="w-4 h-4 rounded bg-mail-border/30" />
          <div className="w-32 h-3.5 rounded bg-mail-border/40" />
          <div className="flex-1 h-3.5 rounded bg-mail-border/30" />
          <div className="w-16 h-3 rounded bg-mail-border/20" />
        </div>
      ))}
    </div>
  );
}
