import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Archive, ArchiveRestore, Mail, MailOpen, Moon, Star, Sun } from 'lucide-react';
import { FilledStar, QUICK_ACTION_ICONS, quickActionIcon } from '../quickActionIcons';
import { QUICK_ACTION_MARKS, QUICK_ACTION_PALETTES, QUICK_ACTION_TYPES } from '../quickActions';
import { ACTION_COLORS, quickActionColorFor } from '../quickActionColors';

// The real lucide, not a double: this is what proves the installed version
// lets `fill` override the outline default it puts on every <svg>.
const fillOf = Icon => /<svg[^>]*\sfill="([^"]*)"/.exec(renderToStaticMarkup(<Icon size={15} />))?.[1];

describe('quick action icons', () => {
  it('draws a filled star for a starred message and an outline one otherwise', () => {
    expect(fillOf(FilledStar)).toBe('currentColor');
    expect(fillOf(Star)).toBe('none');
  });

  it('shows the state the message is in: filled once starred, restore once archived', () => {
    expect(quickActionIcon('star')).toBe(Star);
    expect(quickActionIcon('star', { flagged: true })).toBe(FilledStar);
    expect(quickActionIcon('unstar')).toBe(FilledStar);
    expect(quickActionIcon('archive')).toBe(Archive);
    expect(quickActionIcon('archive', { archived: true })).toBe(ArchiveRestore);
    expect(quickActionIcon('unarchive')).toBe(ArchiveRestore);
  });

  it('keeps the closed envelope for mark read and the open one for mark unread', () => {
    expect(QUICK_ACTION_ICONS.markRead).toBe(Mail);
    expect(QUICK_ACTION_ICONS.toggleRead).toBe(Mail);
    expect(QUICK_ACTION_ICONS.markUnread).toBe(MailOpen);
  });

  it('shows the direction read and theme will take, like their labels', () => {
    expect(quickActionIcon('toggleRead', { read: false })).toBe(Mail);
    expect(quickActionIcon('toggleRead', { read: true })).toBe(MailOpen);
    expect(quickActionIcon('theme', { dark: true })).toBe(Sun);
    expect(quickActionIcon('theme', { dark: false })).toBe(Moon);
  });

  it('has one glyph for every action type', () => {
    expect(QUICK_ACTION_TYPES.filter(action => !QUICK_ACTION_ICONS[action])).toEqual([]);
    expect(QUICK_ACTION_TYPES.filter(action => !quickActionIcon(action))).toEqual([]);
  });

  it('has one color for every action type, defined in dark and in light', () => {
    expect(QUICK_ACTION_TYPES.filter(action => !ACTION_COLORS[action])).toEqual([]);
    const css = readFileSync('src/styles/quick-actions.css', 'utf8');
    for (const value of Object.values(ACTION_COLORS)) {
      expect(css.split(`${value.slice(4, -1)}: #`), value).toHaveLength(3);
    }
  });

  it('colors no spacer or divider', () => {
    for (const palette of QUICK_ACTION_PALETTES) {
      for (const action of QUICK_ACTION_MARKS) expect(quickActionColorFor({ id: action, action }, palette)).toBeUndefined();
    }
  });
});
