// @vitest-environment node
/** Each promise of the records archive names the tests that prove it; a promise whose test is gone fails here. */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { TABLE, cargoResults, demands, report } from '../../scripts/records-evidence.mjs';

const rows = demands(readFileSync(TABLE, 'utf8'));
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Is `test` in `source`, and does it run? */
export const runs = (source, test, rust) => rust
  ? new RegExp(`#\\[(?:tokio::)?test[^\\]]*\\]\\s*(?:async )?fn ${escape(test)}\\b`).test(source)
  : new RegExp(`^\\s*(?:it|test)\\((['"\`])${escape(test)}\\1`, 'm').test(source);

describe('records archive demands', () => {
  it('names a test that exists and runs for every promise', () => {
    expect(rows.length).toBeGreaterThan(40);
    const missing = rows.filter((r) => !runs(readFileSync(r.file, 'utf8'), r.test, r.file.endsWith('.rs')));
    expect(missing).toEqual([]);
  });

  it('names every archive test of the core, so a new one gets its promise', () => {
    const named = new Set(rows.map((r) => r.test));
    for (const file of ['src-core/src/records/tests.rs', 'src-core/tests/records_proof.rs', 'src-daemon/src/handlers/records_tests.rs']) {
      const all = [...readFileSync(file, 'utf8').matchAll(/#\[(?:tokio::)?test[^\]]*\]\s*(?:#\[[^\]]*\]\s*)*(?:async )?fn (\w+)/g)].map((m) => m[1]);
      expect(all.filter((t) => !named.has(t)), file).toEqual([]);
    }
  });

  it('sees a test that is gone, renamed or switched off', () => {
    expect(runs('#[test]\nfn a_b() {', 'a_b', true)).toBe(true);
    expect(runs('#[tokio::test(flavor = "multi_thread")]\nasync fn a_b() {', 'a_b', true)).toBe(true);
    expect(runs('#[test]\n#[ignore]\nfn a_b() {', 'a_b', true)).toBe(false);
    expect(runs('#[test]\nfn a_b_c() {', 'a_b', true)).toBe(false);
    expect(runs("it('works', ", 'works', false)).toBe(true);
    expect(runs("it.skip('works', ", 'works', false)).toBe(false);
  });

  it('reports what cargo said, and a test that never ran as such', () => {
    const results = cargoResults('test records::tests::a ... ok\ntest b ... FAILED\ntest c ... ignored\n');
    expect([...results]).toEqual([['a', 'passed'], ['b', 'failed'], ['c', 'ignored']]);
    const text = report({ rows: ['a', 'b', 'd'].map((test) => ({ promise: 'P', test })), results, version: '1.2.3', commit: 'abc', date: 'now', log: 'x' });
    expect(text).toContain('1 of 3 passed.');
    expect(text).toContain('| P | d | did not run |');
  });

  it('puts the results into every release', () => {
    const release = readFileSync('.github/workflows/release.yml', 'utf8');
    expect(release).toMatch(/records-evidence:\n {4}needs: tag\n/);
    expect(release).toMatch(/node scripts\/records-evidence\.mjs /);
    expect(release).toMatch(/create-release:\n {4}needs: \[[^\]]*records-evidence/);
  });
});
