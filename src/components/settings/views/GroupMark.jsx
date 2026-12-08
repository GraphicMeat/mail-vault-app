import React from 'react';
import { Inbox } from 'lucide-react';

/**
 * An account group's mark in its colour: the inbox glyph tinted ('tinted'), or white on a badge
 * the size of an account avatar ('bubble', 'trailing'). The sidebar's group row and the Layout
 * settings sample both draw it.
 */
export function GroupMark({ style, color }) {
  return style === 'tinted'
    ? <Inbox size={17} className="sidebar-group-icon" style={{ color }} aria-hidden="true" />
    : <span className="sidebar-group-avatar" style={{ backgroundColor: color }} aria-hidden="true"><Inbox size={14} /></span>;
}
