import { describe, it, expect } from 'vitest';
import { formatRecipientLine } from '../recipientLine';

describe('formatRecipientLine', () => {
  it('shows name and address together', () => {
    expect(formatRecipientLine([{ name: 'Ann Lee', address: 'ann@x.com' }])).toBe('Ann Lee <ann@x.com>');
  });
  it('shows bare address when no name, or name equals address', () => {
    expect(formatRecipientLine([{ name: '', address: 'a@x.com' }, { name: 'b@x.com', address: 'b@x.com' }])).toBe('a@x.com, b@x.com');
  });
  it('falls back to name when no address', () => {
    expect(formatRecipientLine([{ name: 'Undisclosed recipients' }])).toBe('Undisclosed recipients');
  });
  it('masks name as name and address as email', () => {
    const pa = (v, kind) => `${kind}:${v}`;
    expect(formatRecipientLine([{ name: 'Ann', address: 'ann@x.com' }], pa)).toBe('name:Ann <email:ann@x.com>');
  });
  it('tolerates non-array input', () => {
    expect(formatRecipientLine(undefined)).toBe('');
  });
});
