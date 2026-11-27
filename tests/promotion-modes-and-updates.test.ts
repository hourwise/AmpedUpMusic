import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openEphemeralDatabase } from '../src/db/local.ts';
import { migrate } from '../src/db/migrations.ts';
import { applySeed } from '../src/db/seed.ts';
import { parseGigInput, type ValidatedGigInput } from '../src/lib/validation.ts';
import { SITE } from '../src/lib/site.ts';
import { musicEventJsonLd, sitemapPaths } from '../src/lib/seo.ts';
import { createServices } from '../src/services/index.ts';
import { createD1GigMutations } from '../src/services/d1/events.ts';
import { createD1OrderMutations } from '../src/services/orders/service.ts';
import { createD1Updates, parseUpdateForm } from '../src/services/d1/updates.ts';
import type { PaymentProvider } from '../src/services/contracts.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const operator = { email: 'promoter@example.invalid', sub: 'synthetic-operator' };
const now = () => new Date('2099-12-03T12:00:00.000Z');
const external = 'https://box-office.example.invalid/first-show?from=amped';
const returnUrl = 'https://amped.test/checkout/return';

function gigPayload(title: string, overrides: Record<string, unknown> = {}) {
  return {
    title,
    description: 'A synthetic live music event for checking booking settings.',
    venueId: 'ven_lomax',
    doorsAt: '2099-12-05T19:00',
    startsAt: '2099-12-05T20:00',
    ageRestriction: '16-plus',
    accessibilityNotes: 'Level access via the main entrance.',
    lineup: ['art_glass_hearts'],
    ticketTypes: [{ name: 'General Admission', price: '12', capacity: '20' }],
    ...overrides,
  };
}

function gigInput(title: string, overrides: Record<string, unknown> = {}): ValidatedGigInput {
  const result = parseGigInput(gigPayload(title, overrides));
  if (!result.ok) throw new Error(JSON.stringify(result.fields));
  return result.value;
}

function updateForm(values: Record<string, string>): FormData {
  const form = new FormData();
  for (const [name, value] of Object.entries(values)) form.set(name, value);
  return form;
}

describe('booking methods and site updates', () => {
  let local: Awaited<ReturnType<typeof openEphemeralDatabase>>;
  let db: D1Database;
  let eventId: string;

  beforeAll(async () => {
    local = await openEphemeralDatabase();
    db = local.db;
    await migrate(db);
    await applySeed(db);
  });
  afterAll(async () => local.dispose());

  async function publish(input: ValidatedGigInput) {
    const gigs = createD1GigMutations(db, now);
    const created = await gigs.create(input, operator);
    await gigs.publish(created.id, operator);
    return created;
  }

  function provider() {
    return {
      name: 'sumup',
      createCheckout: vi.fn(async () => ({
        checkoutId: crypto.randomUUID(),
        redirectUrl: 'https://checkout.example.invalid/session',
        expiresAt: '2099-12-03T12:30:00.000Z',
      })),
      confirm: vi.fn(async () => ({ status: 'pending' as const })),
      verifyWebhook: vi.fn(async () => null),
    } satisfies PaymentProvider;
  }

  it('validates a link for external booking and publishes mixed gigs without fake inventory', async () => {
    for (const link of ['', 'http://box-office.example.invalid/show', 'https://name@box-office.example.invalid/show']) {
      expect(parseGigInput(gigPayload('Unsafe link', { ticketingMode: 'external', externalTicketUrl: link })))
        .toMatchObject({ ok: false, fields: { externalTicketUrl: expect.any(String) } });
    }
    const linked = await publish(gigInput('External Gig', {
      ticketingMode: 'external', externalTicketUrl: external, ticketTypes: [],
    }));
    eventId = linked.id;
    const direct = await publish(gigInput('Direct Gig'));
    const listingOnly = await publish(gigInput('Promotion-only Gig', { ticketingMode: 'disabled', ticketTypes: [] }));

    const gigs = createServices(db).events;
    const [offsite, house, announcement] = await Promise.all([
      gigs.getBySlug(linked.slug), gigs.getBySlug(direct.slug), gigs.getBySlug(listingOnly.slug),
    ]);
    expect(offsite).toMatchObject({ ticketingMode: 'external', externalBookingHref: external, onSale: false, ticketTypes: [] });
    expect(offsite?.priceFromInPence).toBeUndefined();
    // AMP-R2: the external gig's offer points at the provider's booking page and
    // names Amped Up as the seller. It claims no price and no availability,
    // because the platform holds both - that is the "no fake inventory" rule.
    expect(musicEventJsonLd(offsite!)).toMatchObject({
      organizer: { '@type': 'Organization', name: SITE.name },
      offers: [
        {
          '@type': 'Offer',
          category: 'https://schema.org/EventTicket',
          url: external,
          seller: { '@type': 'Organization', name: SITE.name },
        },
      ],
    });
    const [externalOffer] = (musicEventJsonLd(offsite!) as { offers: Record<string, unknown>[] }).offers;
    expect(externalOffer).not.toHaveProperty('price');
    expect(externalOffer).not.toHaveProperty('availability');
    expect(musicEventJsonLd(announcement!)).not.toHaveProperty('offers');
    expect(house).toMatchObject({ ticketingMode: 'internal', onSale: true, priceFromInPence: 1200 });
    expect(announcement).toMatchObject({ ticketingMode: 'disabled', onSale: false });
    const sales = (await gigs.listOnSale()).map(({ id }) => id);
    expect(sales).toEqual(expect.arrayContaining([linked.id, direct.id]));
    expect(sales).not.toContain(listingOnly.id);
    expect((await gigs.listUpcoming()).map(({ id }) => id)).toContain(listingOnly.id);

    const duplicate = await createD1GigMutations(db, now).duplicate(linked.id, {
      doorsAt: '2099-12-06T19:00:00.000Z', startsAt: '2099-12-06T20:00:00.000Z',
    }, operator);
    expect(await createServices(db).admin.getById(duplicate.id)).toMatchObject({
      status: 'draft', ticketingMode: 'disabled', externalTicketUrl: undefined,
    });
  });

  it('keeps existing allocations, blocks new local purchases and refuses an in-flight redirect after switching', async () => {
    const input = gigInput('Switchable Gig', { guestList: '4' });
    const gig = await publish(input);
    const gigs = createD1GigMutations(db, now);
    const ticket = await db.prepare("select id from ticket_types where event_id = ? and visibility = 'public'")
      .bind(gig.id).first<{ id: string }>();
    const buyer = {
      eventId: gig.id, items: [{ ticketTypeId: ticket!.id, quantity: 1 }],
      customerName: 'Synthetic Buyer', customerEmail: 'buyer@example.invalid',
    };
    const localOrders = createD1OrderMutations(db, now);
    const paymentProvider = provider();
    const originalKey = crypto.randomUUID();
    const original = await localOrders.startHostedCheckout(buyer, paymentProvider, returnUrl, originalKey);
    expect(original.state).toBe('ready');
    expect(paymentProvider.createCheckout).toHaveBeenCalledTimes(1);

    const externalInput = gigInput(input.title, { ticketingMode: 'external', externalTicketUrl: external });
    paymentProvider.createCheckout.mockImplementationOnce(async () => {
      await gigs.update(gig.id, externalInput, operator);
      return { checkoutId: crypto.randomUUID(), redirectUrl: 'https://checkout.example.invalid/race', expiresAt: '2099-12-03T12:30:00.000Z' };
    });
    await expect(localOrders.startHostedCheckout(buyer, paymentProvider, returnUrl, crypto.randomUUID())).rejects.toThrow(/available/i);
    const reopened = await localOrders.getCheckoutStatus(originalKey, true);
    expect(reopened).toMatchObject({ state: 'pending' });
    expect(reopened).not.toHaveProperty('resumeUrl');
    await expect(localOrders.startHostedCheckout(buyer, paymentProvider, returnUrl, crypto.randomUUID())).rejects.toThrow(/not taking orders/i);
    await gigs.update(gig.id, gigInput(input.title, { ticketingMode: 'disabled' }), operator);
    await expect(localOrders.startHostedCheckout(buyer, paymentProvider, returnUrl, crypto.randomUUID())).rejects.toThrow(/not taking orders/i);
    expect(paymentProvider.createCheckout).toHaveBeenCalledTimes(2);

    const preserved = await db.prepare('select visibility, capacity from ticket_types where event_id = ? order by visibility')
      .bind(gig.id).all();
    expect(preserved.results).toEqual([{ visibility: 'hidden', capacity: 4 }, { visibility: 'public', capacity: 20 }]);
    if (original.state !== 'ready') throw new Error('Missing original checkout');
    expect(await db.prepare('select status from orders where id = ?').bind(original.checkout.orderId).first())
      .toEqual({ status: 'awaiting_payment' });
  });

  it('stores drafts privately and publishes a gig recap at a stable update URL', async () => {
    const updates = createD1Updates(db, now);
    const input = parseUpdateForm(updateForm({
      kind: 'recap', title: 'A big night & a full room', body: 'Thank you for coming.\n\nSee you at the next gig.',
      eventId,
    }));
    const id = await updates.save(undefined, input, 'draft', operator.email);
    const draft = (await updates.listAdmin()).find((post) => post.id === id)!;
    expect(await updates.getPublished(draft.slug)).toBeNull();
    expect(await updates.listPublished(eventId)).toEqual([]);

    await updates.save(id, input, 'publish', operator.email);
    expect(await updates.listPublished(eventId)).toMatchObject([{ id, kind: 'recap', publishedAt: now().toISOString() }]);
    expect(await updates.listPublished('another-gig')).toEqual([]);
    await updates.save(id, { ...input, title: 'A new headline' }, 'save', operator.email);
    expect(await updates.getPublished(draft.slug)).toMatchObject({ id, title: 'A new headline' });
    const sitemap = (slugs: string[]) => sitemapPaths({ events: [], artistSlugs: [], updateSlugs: slugs });
    expect(sitemap(await updates.listPublishedSlugs())).toContain(`/news/${draft.slug}`);

    await Promise.all([updates.unpublish(id, operator.email), updates.unpublish(id, operator.email)]);
    expect(await updates.getPublished(draft.slug)).toBeNull();
    expect(sitemap(await updates.listPublishedSlugs())).not.toContain(`/news/${draft.slug}`);
    expect(await db.prepare("select count(*) as n from audit_log where action = 'update.unpublished' and entity_id = ?")
      .bind(id).first()).toEqual({ n: 1 });
  });

  it('accepts a social link without article text and requires useful image descriptions', async () => {
    const fields = { kind: 'social', title: 'New photos from the gig', linkUrl: 'https://social.example.invalid/photo' };
    expect(() => parseUpdateForm(updateForm({ ...fields, linkUrl: '' }))).toThrow();
    expect(() => parseUpdateForm(updateForm({ ...fields, imageUrl: '/media/photo_01' }))).toThrow();
    const input = parseUpdateForm(updateForm({ ...fields, imageUrl: '/media/photo_01', imageAlt: 'The audience at a gig' }));
    const updates = createD1Updates(db, now);
    await updates.save(undefined, input, 'publish', operator.email);
    expect(await updates.listPublished()).toMatchObject([{ ...input, publishedAt: now().toISOString() }]);
  });
});
