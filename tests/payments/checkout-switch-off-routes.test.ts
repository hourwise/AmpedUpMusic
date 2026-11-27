/**
 * AMPED-R1: with the site-level checkout switch off, every public checkout
 * route answers with one clear "Amped Up sells the ticket through the named
 * provider" response BEFORE anything is read, and no service - therefore no
 * SumUp client - is reachable. The services module is mocked wholesale with
 * spies that fail the test on contact, so "no SumUp call is possible" is
 * asserted, not assumed.
 *
 * The route modules are imported dynamically AFTER `process.env` is set,
 * because `src/services/checkout-switch.ts` resolves its setting once at
 * module load - the same way a Worker isolate does.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const routeServices = vi.hoisted(() => ({
  getCheckout: vi.fn(),
  getCheckoutStatus: vi.fn(),
  getSumUpVerification: vi.fn(),
  getAdminGigMutations: vi.fn(),
}));

vi.mock('../../src/services/index.ts', () => routeServices);

describe('public checkout routes with AMPED_CHECKOUT_ENABLED off', () => {
  let orders: typeof import('../../src/pages/api/checkout/orders.ts');
  let confirm: typeof import('../../src/pages/api/checkout/confirm.ts');
  let status: typeof import('../../src/pages/api/checkout/status.ts');
  let webhook: typeof import('../../src/pages/api/webhooks/sumup.ts');
  let gigCreate: typeof import('../../src/pages/api/admin/gigs/index.ts');
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeAll(async () => {
    process.env.AMPED_CHECKOUT_ENABLED = 'off';
    // A fetch this blatant would be a SumUp call with a gun behind it.
    fetchSpy = vi.fn(() => {
      throw new Error('network call attempted while the checkout switch is off');
    });
    vi.stubGlobal('fetch', fetchSpy);
    // Import AFTER the env var exists: the switch resolves at module load.
    orders = await import('../../src/pages/api/checkout/orders.ts');
    confirm = await import('../../src/pages/api/checkout/confirm.ts');
    status = await import('../../src/pages/api/checkout/status.ts');
    webhook = await import('../../src/pages/api/webhooks/sumup.ts');
    gigCreate = await import('../../src/pages/api/admin/gigs/index.ts');
  });

  afterAll(() => {
    delete process.env.AMPED_CHECKOUT_ENABLED;
    vi.unstubAllGlobals();
  });

  async function expectCheckoutDisabled(response: Response): Promise<void> {
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = (await response.json()) as { ok: boolean; error: string; message: string };
    expect(body.ok).toBe(false);
    expect(body.error).toBe('checkout-disabled');
    expect(body.message).toMatch(/sold by Amped Up through the ticketing provider listed/i);
  }

  it('POST /api/checkout/orders refuses before validating even the attempt key', async () => {
    // No Checkout-Attempt header at all: the pre-switch code would have said
    // 400 invalid-attempt. 503 checkout-disabled proves the gate is FIRST.
    const response = await orders.POST({
      request: new Request('http://localhost/api/checkout/orders', {
        method: 'POST',
        body: JSON.stringify({ eventSlug: 'anything', items: [] }),
      }),
    } as Parameters<typeof orders.POST>[0]);
    await expectCheckoutDisabled(response);
    expect(routeServices.getCheckout).not.toHaveBeenCalled();
  });

  it('POST /api/checkout/confirm refuses without reading the body', async () => {
    const response = await confirm.POST({
      request: new Request('http://localhost/api/checkout/confirm', {
        method: 'POST',
        body: 'not even json',
      }),
    } as Parameters<typeof confirm.POST>[0]);
    await expectCheckoutDisabled(response);
    expect(routeServices.getCheckout).not.toHaveBeenCalled();
  });

  it('GET /api/checkout/status says so plainly instead of 404-ing the key', async () => {
    const response = await status.GET({
      request: new Request('http://localhost/api/checkout/status', {
        headers: { 'Checkout-Attempt': 'a'.repeat(32) },
      }),
    } as Parameters<typeof status.GET>[0]);
    await expectCheckoutDisabled(response);
    expect(routeServices.getCheckoutStatus).not.toHaveBeenCalled();
  });

  it('POST /api/webhooks/sumup acknowledges and stops, touching nothing', async () => {
    // SumUp retries non-2xx; an empty 204 is this route's documented
    // "finished with this, do not send it again" language. While the switch
    // is off nothing this notification describes could ever verify.
    const response = await webhook.POST({
      request: new Request('http://localhost/api/webhooks/sumup', {
        method: 'POST',
        body: JSON.stringify({ event_type: 'CHECKOUT_STATUS_CHANGED', id: 'checkout-abc' }),
      }),
    } as Parameters<typeof webhook.POST>[0]);
    expect(response.status).toBe(204);
    expect(routeServices.getSumUpVerification).not.toHaveBeenCalled();
  });

  it('no route reached the network or a service seam', () => {
    expect(fetchSpy).not.toHaveBeenCalled();
    for (const spy of Object.values(routeServices)) expect(spy).not.toHaveBeenCalled();
  });

  it('the admin create route rejects internal mode with the switch message', async () => {
    vi.clearAllMocks();
    const response = await gigCreate.POST({
      request: new Request('http://localhost/api/admin/gigs', {
        method: 'POST',
        body: JSON.stringify({
          title: 'Switched Off Gig',
          description: 'A synthetic gig payload that asks for the internal checkout mode.',
          venueId: 'ven_lomax',
          doorsAt: '2099-12-05T19:00',
          startsAt: '2099-12-05T20:00',
          ageRestriction: '16-plus',
          accessibilityNotes: 'Level access via the main entrance.',
          lineup: ['art_glass_hearts'],
          ticketingMode: 'internal',
          ticketTypes: [{ name: 'General Admission', price: '12', capacity: '20' }],
        }),
      }),
      locals: { operator: { email: 'promoter@example.invalid', sub: 'synthetic' } },
    } as Parameters<typeof gigCreate.POST>[0]);
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string; fields: Record<string, string> };
    expect(body.error).toBe('invalid');
    expect(body.fields.ticketingMode).toMatch(/switched off/i);
    expect(routeServices.getAdminGigMutations).not.toHaveBeenCalled();
  });

  it('the admin create route still accepts an external gig while switched off', async () => {
    const response = await gigCreate.POST({
      request: new Request('http://localhost/api/admin/gigs', {
        method: 'POST',
        body: JSON.stringify({
          title: 'Offsite Gig',
          description: 'A synthetic gig payload that sends customers to a ticketing provider.',
          venueId: 'ven_lomax',
          doorsAt: '2099-12-05T19:00',
          startsAt: '2099-12-05T20:00',
          ageRestriction: '16-plus',
          accessibilityNotes: 'Level access via the main entrance.',
          lineup: ['art_glass_hearts'],
          ticketingMode: 'external',
          externalTicketUrl: 'https://box-office.example.invalid/show?from=amped',
          ticketTypes: [],
        }),
      }),
      locals: { operator: { email: 'promoter@example.invalid', sub: 'synthetic' } },
    } as Parameters<typeof gigCreate.POST>[0]);
    // Validation passed, so the (mocked) mutation seam IS reached now - the
    // only thing that stopped the previous payload was the switch rejection.
    expect(routeServices.getAdminGigMutations).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(500); // the mock returned undefined; fine here
  });
});
