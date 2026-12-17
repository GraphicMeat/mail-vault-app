// macOS: the window moves from the whole top band of each pane, text and gaps included, not only
// from the bare background between controls. Tauri's `data-tauri-drag-region="deep"` makes a
// header's whole subtree a drag handle while its buttons and links stay clickable.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

const src = file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

describe('window drag regions', () => {
  it('the sidebar header drags from its whole area', () => {
    expect(src('Sidebar.jsx')).toMatch(/data-tauri-drag-region="deep" data-testid="sidebar-header"/);
  });

  it('the list header drags from its whole area', () => {
    expect(src('EmailList.jsx')).toMatch(/data-tauri-drag-region="deep" data-testid="email-list-header"/);
  });

  it('the reader drags from its subject band, not an 8px strip alone', () => {
    const viewer = src('EmailViewer.jsx');
    expect(viewer).toMatch(/data-tauri-drag-region="deep"[^>]*className="viewer-swap/);
  });
});
