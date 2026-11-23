import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openEphemeralDatabase } from '../../src/db/local.ts';
import { migrate } from '../../src/db/migrations.ts';
import { applySeed } from '../../src/db/seed.ts';
import type { PaymentProvider } from '../../src/services/contracts.ts';
import { CheckoutAttemptConflict, createD1OrderMutations } from '../../src/services/orders/service.ts';
import { SumUpError } from '../../src/services/payments/sumup/types.ts';

const routeServices = vi.hoisted(() => ({ getCheckout: vi.fn(), getCheckoutStatus: vi.fn() }));
vi.mock('../../src/services/index.ts', () => routeServices);
import { POST } from '../../src/pages/api/checkout/orders.ts';
import { GET } from '../../src/pages/api/checkout/status.ts';

const input = {
  eventId: 'evt_glass_hearts_nov',
  items: [{ ticketTypeId: 'tt_gh_ga', quantity: 1 }],
  customerName: 'Synthetic Buyer',
  customerEmail: 'buyer@example.test',
};
const initialTime = new Date('2026-09-23T20:00:00.000Z');
const expiresAt = '2026-09-23T20:30:00.000Z';
const returnUrl = 'https://amped.test/checkout/return';

function providerWith(create = async () => ({
  checkoutId: crypto.randomUUID(),
  redirectUrl: 'https://pay.example.test/session',
  expiresAt,
})) {
  return {
    name: 'sumup',
    isDefinitiveCheckoutFailure: (error) => error instanceof SumUpError && error.status === 400,
    createCheckout: vi.fn(create),
    confirm: vi.fn(async () => ({ status: 'pending' as const })),
    verifyWebhook: vi.fn(async () => null),
  } satisfies PaymentProvider;
}

describe('durable checkout attempts', () => {
  let local: Awaited<ReturnType<typeof openEphemeralDatabase>>;
  let db: D1Database;
  let now = initialTime;

  beforeAll(async () => {
    local = await openEphemeralDatabase();
    db = local.db;
    await migrate(db);
    await applySeed(db);
  });

  afterAll(async () => {
    await local.dispose();
  });

  const service = () => createD1OrderMutations(db, () => now);
  const start = (key: string, provider: PaymentProvider) =>
    service().startHostedCheckout(input, provider, returnUrl, key);

  it('returns the original hosted URL after an HTTP response is lost and stores no raw key', async () => {
    const key = crypto.randomUUID();
    const provider = providerWith();
    routeServices.getCheckout.mockReturnValue({ orders: service(), provider });
    routeServices.getCheckoutStatus.mockImplementation(service().getCheckoutStatus.bind(service()));
    const request = () => ({ request: new Request('https://amped.test/api/checkout/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Checkout-Attempt': key },
      body: JSON.stringify(input),
    }) }) as Parameters<typeof POST>[0];

    const first = await POST(request());
    expect(first.status).toBe(201);
    const resumed = await POST(request());
    expect(resumed.status).toBe(200);
    const result = await resumed.json() as { state: string; orderId: string; reference: string; redirectUrl: string };
    expect(result).toMatchObject({ state: 'ready', redirectUrl: 'https://pay.example.test/session' });
    expect(provider.createCheckout).toHaveBeenCalledOnce();
    expect(provider.createCheckout).toHaveBeenCalledWith(expect.objectContaining({ returnUrl }));
    expect((await db.prepare('select checkout_attempt_hash from orders where id = ?')
      .bind(result.orderId).first<{ checkout_attempt_hash: string }>())?.checkout_attempt_hash)
      .toMatch(/^[a-f0-9]{64}$/);

    const status = async (supplied: string, allowResume = false) => GET({ request: new Request(
      'https://amped.test/api/checkout/status?status=paid', { headers: { 'Checkout-Attempt': supplied, ...(allowResume ? { 'Checkout-Resume': '1' } : {}) } },
    ) } as Parameters<typeof GET>[0]);
    const pending = await status(key);
    expect(pending.headers.get('cache-control')).toBe('no-store');
    expect(await pending.json()).toEqual({ state: 'pending', reference: result.reference });
    expect(await (await status(key, true)).json()).toEqual({
      state: 'pending', reference: result.reference, resumeUrl: result.redirectUrl,
    });
    expect((await status(crypto.randomUUID(), true)).status).toBe(404);
    expect((await status(result.reference)).status).toBe(404);
  });

  it('lets exactly one concurrent writer create a session and refuses altered details', async () => {
    const key = crypto.randomUUID();
    const provider = providerWith();
    const results = await Promise.all(Array.from({ length: 8 }, () => start(key, provider)));
    expect(provider.createCheckout).toHaveBeenCalledOnce();
    expect(results.filter((result) => result.state === 'ready' && result.created)).toHaveLength(1);
    const ready = results.find((result) => result.state === 'ready');
    expect(ready?.checkout.orderId).toBeTruthy();
    const orders = await db.prepare('select count(*) n from orders where reference = ?')
      .bind(ready?.checkout.reference).first<{ n: number }>();
    expect(orders?.n).toBe(1);
    await expect(service().startHostedCheckout({ ...input, customerEmail: 'other@example.test' },
      provider, returnUrl, key)).rejects.toBeInstanceOf(CheckoutAttemptConflict);
    expect(provider.createCheckout).toHaveBeenCalledOnce();
  });

  it('keeps an ambiguous provider attempt pending without posting again or taking stock', async () => {
    const provider = providerWith(async () => { throw new SumUpError('timeout', 'synthetic timeout', undefined, true); });
    const key = crypto.randomUUID();
    const first = await start(key, provider);
    expect(first.state).toBe('pending');
    expect(await start(key, provider)).toEqual(first);
    expect(provider.createCheckout).toHaveBeenCalledOnce();
    expect(await db.prepare('select status, reservation_expires_at, payment_reference from orders where reference = ?')
      .bind('reference' in first ? first.reference : '').first()).toEqual({
      status: 'pending', reservation_expires_at: null, payment_reference: null,
    });
  });

  it('distinguishes a definitive rejected start from an expired or confirmed payment', async () => {
    const rejected = providerWith(async () => { throw new SumUpError('http', 'synthetic rejection', 400); });
    const rejectedKey = crypto.randomUUID();
    const failed = await start(rejectedKey, rejected);
    expect(failed.state).toBe('failed');
    expect(await start(rejectedKey, rejected)).toEqual(failed);
    expect(rejected.createCheckout).toHaveBeenCalledOnce();

    const confirmedKey = crypto.randomUUID();
    const paid = await start(confirmedKey, providerWith());
    if (paid.state !== 'ready') throw new Error('Expected a hosted session');
    await service().noteVerifiedDecline(paid.checkout.orderId, 'different-checkout');
    expect((await service().getCheckoutStatus(confirmedKey))?.state).toBe('pending');
    await service().noteVerifiedDecline(paid.checkout.orderId, paid.checkout.checkoutId);
    expect((await service().getCheckoutStatus(confirmedKey))?.state).toBe('declined');
    await service().applyVerifiedPayment({
      orderId: paid.checkout.orderId,
      checkoutId: paid.checkout.checkoutId,
      provider: 'sumup',
      transactionId: crypto.randomUUID(),
      paidAt: initialTime.toISOString(),
    });
    await service().noteVerifiedDecline(paid.checkout.orderId, paid.checkout.checkoutId);
    expect(await service().getCheckoutStatus(confirmedKey)).toEqual({ state: 'confirmed', reference: paid.checkout.reference });

    const expiredKey = crypto.randomUUID();
    const expired = await start(expiredKey, providerWith());
    expect(expired.state).toBe('ready');
    now = new Date(expiresAt);
    try {
      expect((await service().getCheckoutStatus(expiredKey))?.state).toBe('review');
      const provider = providerWith();
      expect((await start(expiredKey, provider)).state).toBe('review');
      expect(provider.createCheckout).not.toHaveBeenCalled();
      await service().expireDueReservations(now);
      expect((await service().getCheckoutStatus(confirmedKey))?.state).toBe('confirmed');
    } finally {
      now = initialTime;
    }
  });

  it('refuses a hosted URL if the gig stops selling while the provider is opening checkout', async () => {
    const key = crypto.randomUUID();
    const provider = providerWith(async () => {
      await db.prepare("update events set status = 'cancelled', status_message = 'Synthetic cancellation' where id = ?").bind(input.eventId).run();
      return { checkoutId: crypto.randomUUID(), redirectUrl: 'https://pay.example.test/session', expiresAt };
    });
    try {
      await expect(start(key, provider)).rejects.toThrow(/no longer available/i);
      expect((await service().getCheckoutStatus(key))?.state).toBe('failed');
    } finally {
      await db.prepare("update events set status = 'published' where id = ?").bind(input.eventId).run();
    }
  });
});
