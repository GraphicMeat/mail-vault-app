import { describe, it, expect } from 'vitest';
import { hasValidCredentials } from '../../src/services/authUtils';

// ---------------------------------------------------------------------------
// hasValidCredentials — shared credential helper
// ---------------------------------------------------------------------------
describe('hasValidCredentials', () => {
  it('returns false for null', () => {
    expect(hasValidCredentials(null)).toBe(false);
  });

  it('returns false for undefined', () => {
    expect(hasValidCredentials(undefined)).toBe(false);
  });

  it('returns false for empty account', () => {
    expect(hasValidCredentials({})).toBe(false);
  });

  it('returns true for password account', () => {
    expect(hasValidCredentials({ password: 'secret' })).toBe(true);
  });

  it('returns true for OAuth2 account with token', () => {
    expect(hasValidCredentials({
      authType: 'oauth2',
      oauth2AccessToken: 'tok_123'
    })).toBe(true);
  });

  it('returns false for OAuth2 account without token', () => {
    expect(hasValidCredentials({ authType: 'oauth2' })).toBe(false);
  });

  it('returns false for OAuth2 with empty string token', () => {
    expect(hasValidCredentials({
      authType: 'oauth2',
      oauth2AccessToken: ''
    })).toBe(false);
  });

  it('returns true when both password and OAuth2 present', () => {
    expect(hasValidCredentials({
      password: 'secret',
      authType: 'oauth2',
      oauth2AccessToken: 'tok_123'
    })).toBe(true);
  });

  it('returns false for non-oauth2 authType without password', () => {
    expect(hasValidCredentials({ authType: 'password' })).toBe(false);
  });
});
