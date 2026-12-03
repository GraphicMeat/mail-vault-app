// Every reader lays its attachment rows out with the one width-aware grid.
// The geometry itself is measured in tests/e2e/connected-attachments.test.js;
// jsdom has no layout.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

describe('attachment rows', () => {
  it.each(['EmailViewer.jsx', 'email/ThreadView.jsx', 'email/FullViewEmailModal.jsx'])('%s uses the shared grid', (file) => {
    const source = readFileSync(resolve(process.cwd(), 'src/components', file), 'utf8');
    const row = source.indexOf('<AttachmentItem');
    expect(row).toBeGreaterThan(0);
    expect(source.slice(row - 300, row)).toContain('className="attachment-grid"');
  });
});
