import React from 'react';
import { Inbox } from 'lucide-react';

/**
 * An account group's mark in its colour: the inbox glyph tinted ('tinted'), or white on a badge
 * the size of an account avatar ('bubble', 'trailing'). The sidebar's group row and the Layout
 * settings sample both draw it. With an `icon` (one emoji) the emoji takes the glyph's place in
 * the badge, and stands alone, uncoloured, in the tinted row. The caller masks it in privacy mode
 * by passing none.
 */
export function GroupMark({ style, color, icon }) {
  if (style === 'tinted') {
    return icon
      ? <span className="sidebar-group-icon sidebar-group-emoji" aria-hidden="true">{icon}</span>
      : <Inbox size={17} className="sidebar-group-icon" style={{ color }} aria-hidden="true" />;
  }
  return <span className="sidebar-group-avatar" style={{ backgroundColor: color }} aria-hidden="true">
    {icon ? <span className="sidebar-group-emoji">{icon}</span> : <Inbox size={14} />}
  </span>;
}
