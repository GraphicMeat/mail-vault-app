import { describe, expect, it } from 'vitest';
import { insightsBodyMatchesHeader, openedSubject } from '../messageIdentity';

const header = { messageId: '<a@x>', from: { address: 'ann@x.test' }, subject: '[...]' };

describe('a subject hidden inside an encrypted message', () => {
  it('does not make the opened body another message', () => {
    expect(insightsBodyMatchesHeader(header, { ...header, subject: 'Salary', smime: { encrypted: 'decrypted' } })).toBe(true);
    expect(insightsBodyMatchesHeader(header, { ...header, subject: 'Salary', pgp: 'decrypted' })).toBe(true);
    expect(insightsBodyMatchesHeader(header, { ...header, subject: 'Salary' })).toBe(false);
    expect(insightsBodyMatchesHeader(header, { ...header, messageId: '<b@x>', smime: { encrypted: 'decrypted' } })).toBe(false);
  });

  it('is told by an opened message only', () => {
    expect(openedSubject({ subject: 'Salary', smime: { encrypted: 'decrypted' } })).toBe('Salary');
    expect(openedSubject({ subject: '[...]', smime: { encrypted: 'locked' } })).toBe(null);
    expect(openedSubject({ subject: 'Plan' })).toBe(null);
  });
});
