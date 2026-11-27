/**
 * AMPED-R1: the site-level Amped Up checkout switch (`AMPED_CHECKOUT_ENABLED`)
 * - decision logic, fail-closed defaults, the SumUp seam gates, admin-input
 * rejection, and the off-state behaviour of real D1-backed projections.
 *
 * Module-level state (`isCheckoutEnabled`) is deliberately resolved once at
 * import, mirroring every other binding read in src/services. Tests therefore
 * mutate `process.env` and re-import through `vi.resetModules()`; each
 * `afterEach` restores the environment so nothing leaks to other files that
 * share a worker.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  CHECKOUT_DISABLED_CODE,
  CHECKOUT_DISABLED_MESSAGE,
  resolveCheckoutEnabled,
} from '../src/services/checkout-switch.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/**
 * A valid create payload for parseGigInput, shaped like the admin form sends.
 */
function gigPayload(ticketingMode?: string) {
  return {
    title: 'Switch Matrix Gig',
    description: 'A synthetic live music event for checking the checkout switch.',
    venueId: 'ven_lomax',
    doorsAt: '2099-12-05T19:00',
    startsAt: '2099-12-05T20:00',
    ageRestriction: '16-plus',
    accessibilityNotes: 'Level access via the main entrance.',
    lineup: ['art_glass_hearts'],
    ...(ticketingMode === undefined ? {} : { ticketingMode }),
    ...(ticketingMode === 'external'
      ? { externalTicketUrl: 'https://box-office.example.invalid/show?from=amped', ticketTypes: [] }
      : {}),
  };
}

afterEach(() => {
  delete process.env.AMPED_CHECKOUT_ENABLED;
  delete process.env.AMPED_ENV;
});

describe('resolveCheckoutEnabled (the whole decision, pure)', () => {
  it('reads the documented truthy and falsy spellings', () => {
    for (const value of ['1', 'true', 'on', 'yes', 'ON', ' True ', 'YES']) {
      expect(resolveCheckoutEnabled({ AMPED_CHECKOUT_ENABLED: value, AMPED_ENV: 'production' })).toBe(true);
    }
    for (const value of ['0', 'false', 'off', 'no', 'OFF', ' False ']) {
      expect(resolveCheckoutEnabled({ AMPED_CHECKOUT_ENABLED: value, AMPED_ENV: 'development' })).toBe(false);
    }
  });

  it('defaults ON everywhere except production', () => {
    for (const env of ['development', 'staging', '', undefined]) {
      expect(resolveCheckoutEnabled({ AMPED_ENV: env })).toBe(true);
    }
  });

  it('defaults OFF in production when unset - fail closed', () => {
    expect(resolveCheckoutEnabled({ AMPED_ENV: 'production' })).toBe(false);
    // An unrecognised value is treated as unset, so production stays off;
    // "the value we could not read" must never be interpreted as permission
    // to take money.
    expect(resolveCheckoutEnabled({ AMPED_CHECKOUT_ENABLED: 'maybe', AMPED_ENV: 'production' })).toBe(false);
  });

  it('lets an explicit value override the environment default in both directions', () => {
    // The release-2 escape hatch, and the staging guarantee:
    expect(resolveCheckoutEnabled({ AMPED_CHECKOUT_ENABLED: 'on', AMPED_ENV: 'production' })).toBe(true);
    expect(resolveCheckoutEnabled({ AMPED_CHECKOUT_ENABLED: 'off', AMPED_ENV: 'staging' })).toBe(false);
  });
});

describe('isCheckoutEnabled as a deployed Worker would load it', () => {
  it('a production build with the var missing is switched off', async () => {
    process.env.AMPED_ENV = 'production';
    vi.resetModules();
    const mod = await import('../src/services/checkout-switch.ts');
    expect(mod.isCheckoutEnabled()).toBe(false);
  });

  it('development and staging load switched on', async () => {
    vi.resetModules();
    const dev = await import('../src/services/checkout-switch.ts');
    expect(dev.isCheckoutEnabled()).toBe(true);

    process.env.AMPED_ENV = 'staging';
    vi.resetModules();
    const staging = await import('../src/services/checkout-switch.ts');
    expect(staging.isCheckoutEnabled()).toBe(true);
  });

  it('the explicit var wins over the environment default', async () => {
    process.env.AMPED_ENV = 'production';
    process.env.AMPED_CHECKOUT_ENABLED = 'on';
    vi.resetModules();
    const mod = await import('../src/services/checkout-switch.ts');
    expect(mod.isCheckoutEnabled()).toBe(true);
  });
});

describe('the SumUp seams refuse while the switch is off', () => {
  it('getCheckout and getSumUpVerification fail before any credential or order is touched', async () => {
    process.env.AMPED_CHECKOUT_ENABLED = 'off';
    vi.resetModules();
    const services = await import('../src/services/index.ts');
    // The message is the switch's own, not the generic configuration error:
    // the switch is checked BEFORE credentials exist are consulted.
    expect(() => services.getCheckout()).toThrow(/switched off/);
    expect(() => services.getSumUpVerification()).toThrow(/switched off/);
    // Reconciliation and discrepancy detection are built on the same seam,
    // so they inherit the refusal:
    expect(() => services.getPaymentReconciliation()).toThrow(/switched off/);
    expect(() => services.getPaymentDiscrepancyDetection()).toThrow(/switched off/);
  });

  it('with the switch ON, the seams walk past it and fail on the missing binding as before', async () => {
    vi.resetModules();
    const services = await import('../src/services/index.ts');
    // Not the switch message - the same fail-closed binding error the
    // pre-switch code produced. The gate did not change the ON path.
    expect(() => services.getCheckout()).toThrow(/D1 binding/);
  });
});

describe('the admin cannot put a gig into internal mode while switched off', () => {
  it('rejects internal mode when checkoutEnabled is false', async () => {
    const { parseGigInput } = await import('../src/lib/validation.ts');
    const result = parseGigInput(gigPayload('internal'), { checkoutEnabled: false });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.fields.ticketingMode).toMatch(/switched off/i);
  });

  it('accepts external and promotion-only gigs while switched off', async () => {
    const { parseGigInput } = await import('../src/lib/validation.ts');
    for (const mode of ['external', 'disabled']) {
      const result = parseGigInput(gigPayload(mode), { checkoutEnabled: false });
      expect(result.ok).toBe(true);
    }
  });

  it('accepts internal mode when the switch is on (and by default)', async () => {
    const { parseGigInput } = await import('../src/lib/validation.ts');
    expect(parseGigInput(gigPayload('internal'), { checkoutEnabled: true }).ok).toBe(true);
    expect(parseGigInput(gigPayload('internal')).ok).toBe(true);
  });
});

describe('an internal gig projected while the switch is off', () => {
  let local: Awaited<ReturnType<typeof import('../src/db/local.ts').openEphemeralDatabase>>;

  afterEach(async () => {
    await local?.dispose();
    local = undefined as never;
  });

  it('shows as promotion only, sells nothing, and leaves only external gigs on sale', async () => {
    process.env.AMPED_CHECKOUT_ENABLED = 'off';
    vi.resetModules();
    const { openEphemeralDatabase } = await import('../src/db/local.ts');
    const { migrate } = await import('../src/db/migrations.ts');
    const { applySeed } = await import('../src/db/seed.ts');
    const { createServices } = await import('../src/services/index.ts');
    const { createD1GigMutations } = await import('../src/services/d1/events.ts');
    const { parseGigInput } = await import('../src/lib/validation.ts');

    local = await openEphemeralDatabase();
    await migrate(local.db);
    await applySeed(local.db);
    const operator = { email: 'promoter@example.invalid', sub: 'synthetic-operator' };
    const gigs = createD1GigMutations(local.db);

    async function publish(payload: Record<string, unknown>) {
      const parsed = parseGigInput(payload);
      if (!parsed.ok) throw new Error(JSON.stringify(parsed.fields));
      const created = await gigs.create(parsed.value, operator);
      await gigs.publish(created.id, operator);
      return created;
    }

    const base = {
      venueId: 'ven_lomax',
      doorsAt: '2099-12-05T19:00',
      startsAt: '2099-12-05T20:00',
      ageRestriction: '16-plus',
      accessibilityNotes: 'Level access via the main entrance.',
      lineup: ['art_glass_hearts'],
    };
    await publish({
      ...base,
      title: 'House Checkout Gig',
      description: 'A synthetic gig saved in the internal Amped Up checkout mode.',
      ticketTypes: [{ name: 'General Admission', price: '12', capacity: '20' }],
      ticketingMode: 'internal',
    });
    await publish({
      ...base,
      title: 'Offsite Provider Gig',
      description: 'A synthetic gig booked through an external ticketing provider.',
      ticketingMode: 'external',
      externalTicketUrl: 'https://box-office.example.invalid/show?from=amped',
    });

    const services = createServices(local.db);
    const onSale = await services.events.listOnSale();
    // The Tickets page renders exactly this list: only the external gig.
    expect(onSale.map((event) => event.title)).toEqual(['Offsite Provider Gig']);

    const house = (await services.events.listUpcoming()).find(
      (event) => event.title === 'House Checkout Gig',
    );
    expect(house).toBeDefined();
    expect(house?.ticketingMode).toBe('disabled');
    expect(house?.savedTicketingMode).toBe('internal');
    expect(house?.onSale).toBe(false);
    expect(house?.priceFromLabel).toBeUndefined();
    expect(house?.externalBookingHref).toBeUndefined();

    const offsite = onSale[0]!;
    expect(offsite.savedTicketingMode).toBe('external');
    expect(offsite.externalBookingHref).toBe('https://box-office.example.invalid/show?from=amped');
  });

  it('keeps internal gigs on sale when the switch is on (no behaviour drift)', async () => {
    vi.resetModules();
    const { openEphemeralDatabase } = await import('../src/db/local.ts');
    const { migrate } = await import('../src/db/migrations.ts');
    const { applySeed } = await import('../src/db/seed.ts');
    const { createServices } = await import('../src/services/index.ts');
    const { createD1GigMutations } = await import('../src/services/d1/events.ts');
    const { parseGigInput } = await import('../src/lib/validation.ts');

    local = await openEphemeralDatabase();
    await migrate(local.db);
    await applySeed(local.db);
    const operator = { email: 'promoter@example.invalid', sub: 'synthetic-operator' };
    const gigs = createD1GigMutations(local.db);
    const parsed = parseGigInput({
      title: 'House Checkout Gig',
      description: 'A synthetic gig saved in the internal Amped Up checkout mode.',
      venueId: 'ven_lomax',
      doorsAt: '2099-12-05T19:00',
      startsAt: '2099-12-05T20:00',
      ageRestriction: '16-plus',
      accessibilityNotes: 'Level access via the main entrance.',
      lineup: ['art_glass_hearts'],
      ticketTypes: [{ name: 'General Admission', price: '12', capacity: '20' }],
      ticketingMode: 'internal',
    });
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.fields));
    const created = await gigs.create(parsed.value, operator);
    await gigs.publish(created.id, operator);

    const services = createServices(local.db);
    const onSale = await services.events.listOnSale();
    expect(onSale.map((event) => event.title)).toContain('House Checkout Gig');
    const house = onSale.find((event) => event.title === 'House Checkout Gig');
    expect(house?.ticketingMode).toBe('internal');
    expect(house?.savedTicketingMode).toBe('internal');
  });
});

describe('the customer-facing answer is one clear message', () => {
  it('says Amped Up sells the ticket and names the provider on the gig page', () => {
    expect(CHECKOUT_DISABLED_MESSAGE).toMatch(/sold by Amped Up through the ticketing provider listed/i);
    expect(CHECKOUT_DISABLED_MESSAGE).toMatch(/Amped Up online checkout is not available/);
    expect(CHECKOUT_DISABLED_CODE).toBe('checkout-disabled');
  });
});
