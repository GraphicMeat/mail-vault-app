// @vitest-environment jsdom
/**
 * Asking for too many codes for one address (3 an hour) is that address's limit, not the
 * billing server's: it must not stop this computer from checking its subscription.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';

const { signinStart, signinVerify, isBillingRateLimited, BillingRateLimitError } = await import('../billingApi');

afterEach(() => vi.unstubAllGlobals());

describe('signinStart rate limit', () => {
  it('reports when to try again without locking every billing call', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: 'rate_limited' }), {
      status: 429, headers: { 'Retry-After': '600', 'Content-Type': 'application/json' },
    })));
    const err = await signinStart('payer@mock.test', 'en').catch(e => e);
    expect(err).toBeInstanceOf(BillingRateLimitError);
    expect(err.retryAfterMs).toBe(600_000);
    expect(isBillingRateLimited()).toBe(false);
  });

  // Several devices can wait for a code for one address: the request ref goes with the start,
  // and verify names this computer's refs so the server takes only their codes.
  it('sends the request ref on start and the refs on verify', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, customerId: 'cus_9' }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetch);
    await signinStart('payer@mock.test', 'en', 'K7Q2');
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ email: 'payer@mock.test', lang: 'en', requestId: 'K7Q2' });
    fetch.mockResolvedValueOnce(new Response(JSON.stringify({ customerId: 'cus_9' }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    expect(await signinVerify('payer@mock.test', '806375', ['K7Q2', 'AB3C'])).toBe('cus_9');
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ email: 'payer@mock.test', code: '806375', requestIds: ['K7Q2', 'AB3C'] });
  });
});

