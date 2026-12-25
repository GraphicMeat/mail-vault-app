// @vitest-environment node
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const { parseChangelog } = createRequire(import.meta.url)('../../scripts/generate-changelog.cjs');
const sections = (body) => parseChangelog(`## [1.0.0] - 2026-01-01\n${body}`)[0].sections;

describe('website changelog', () => {
  it('sorts entries without a heading by their label, so no release reads empty', () => {
    expect(sections('- Fixed: a stall.\n- New: a count.\n- Changed: a pause.\n- Fixed: Stop.\n- iPhone: it turns.')).toEqual([
      { name: 'Added', items: ['A count.'] },
      { name: 'Changed', items: ['A pause.', 'iPhone: it turns.'] },
      { name: 'Fixed', items: ['A stall.', 'Stop.'] },
    ]);
  });

  it('keeps headings, and shows a tag written in an entry as text', () => {
    expect(sections('### Fixed\n- `<b>` and **bold**')).toEqual([
      { name: 'Fixed', items: [expect.stringMatching(/&lt;b&gt;<\/code> and <strong>bold<\/strong>$/)] },
    ]);
  });
});
