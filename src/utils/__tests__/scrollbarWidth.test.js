// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import { scrollbarWidth } from '../scrollbarWidth';

describe('scrollbarWidth', () => {
  afterEach(() => vi.restoreAllMocks());

  it('is the width a classic scrollbar takes from a scrolling box', () => {
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(100);
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(85);
    expect(scrollbarWidth(document)).toBe(15);
    expect(document.body.children.length).toBe(0);
  });

  it('is 0 for overlay scrollbars', () => {
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(100);
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(100);
    expect(scrollbarWidth(document)).toBe(0);
  });
});

describe('sidebar row inset', () => {
  const css = fs.readFileSync('src/styles/sidebar-navigation.css', 'utf8');
  it('takes the scrollbar gutter out of the right padding, so rows sit as far from both edges', () => {
    const rule = css.split('\n').find(line => line.startsWith('.sidebar-navigation-scroll {'));
    expect(rule).toContain('scrollbar-gutter: stable;');
    expect(rule).toContain('var(--sidebar-scrollbar');
    expect(rule).not.toContain('both-edges');
  });
  it('lets the separate lists scroll into the right padding', () => {
    const lines = css.split('\n').filter(line => line.includes('[data-sidebar-folders="separate"]') && /sidebar-(account|folder)-list \{/.test(line) && line.includes('overflow-y: auto'));
    expect(lines).toHaveLength(2);
    for (const line of lines) { expect(line).toContain('var(--sidebar-scrollbar'); expect(line).not.toContain('both-edges'); }
  });
});
