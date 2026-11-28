/**
 * AMP-R4 — door lookup by buyer name or email.
 *
 * Groups do not always arrive together, so the door can search this gig's
 * paid orders by a name/email fragment. The search must stay bounded and
 * scoped (this gig, paid orders only, at most 20 orders) and must show
 * each ticket as used (with time) or unused — while admitting one leaves
 * the rest of the group's tickets untouched. Admission itself is the
 * untouched manual path from AMPED-08B.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { openEphemeralDatabase } from '../../src/db/local.ts';
import { migrate } from '../../src/db/migrations.ts';
import { applySeed } from '../../src/db/seed.ts';
import { createD1OrderMutations } from '../../src/services/orders/service.ts';
import { createMockPaymentProvider } from '../../src/services/payments/mock.ts';
import { createD1TicketIssuance } from '../../src/services/tickets/issuance.ts';
import { createD1TicketCheckIn } from '../../src/services/tickets/check-in.ts';
import { createTicketTokenService, newCredentialId } from '../../src/services/tickets/token.ts';
import { classifyDoorLookupQuery } from '../../src/lib/door-lookup-query.ts';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const NOW = new Date('2026-11-23T20:00:00.000Z');
const EVENT = 'evt_glass_hearts_nov';
const TYPE = 'tt_gh_ga';
const OTHER_EVENT = 'evt_northern_static_oct';
const OTHER_TYPE = 'tt_ns_ga';
const tokens = createTicketTokenService(newCredentialId()); // ephemeral secret

describe('AMP-R4 door name/email search', () => {
  let ephemeral: Awaited<ReturnType<typeof openEphemeralDatabase>>;
  let db: D1Database;
  let serial = 0;
  const checkIn = () => createD1TicketCheckIn(db, tokens, () => NOW);

  beforeAll(async () => {
    ephemeral = await openEphemeralDatabase();
    db = ephemeral.db;
    await migrate(db);
    await applySeed(db);
  });
  afterAll(async () => ephemeral.dispose());

  /** Paid (or, with pay=false, unpaid) order plus its issued ticket refs. */
  async function order(options: {
    eventId: string;
    ticketTypeId: string;
    name: string;
    email: string;
    quantity?: number;
    paid?: boolean;
  }) {
    const orders = createD1OrderMutations(db, () => NOW, (prefix) => `${prefix}_r4_${++serial}`);
    const created = await orders.createOrder({
      eventId: options.eventId,
      items: [{ ticketTypeId: options.ticketTypeId, quantity: options.quantity ?? 1 }],
      customerName: options.name,
      customerEmail: options.email,
      marketingOptIn: false,
    });
    if (options.paid !== false) {
      const provider = createMockPaymentProvider({ now: () => NOW, newId: () => `r4_${++serial}` });
      const checkout = await orders.beginPayment(created.orderId, provider, 'https://amped.test/return');
      await orders.confirmPayment(created.orderId, checkout.checkoutId, provider);
      await createD1TicketIssuance(db, () => NOW).issuePaidOrder(created.orderId);
    }
    const refs = await db
      .prepare('select reference from tickets where order_id = ?1 order by reference')
      .bind(created.orderId)
      .all<{ reference: string }>();
    return { orderId: created.orderId, reference: created.reference, ticketRefs: refs.results.map((r) => r.reference) };
  }

  async function setStatus(orderId: string, status: string) {
    await db.prepare('update orders set status = ?2 where id = ?1').bind(orderId, status).run();
  }

  /** What the route hands the service after classification (lowercased). */
  async function search(query: string, eventId = EVENT) {
    return checkIn().search(eventId, query.toLowerCase());
  }

  it('classifies name fragments the same way the route does', async () => {
    // Integration seam: the classifier turns this fragment into exactly the
    // query string search() expects. (Classifier details: door-lookup-query)
    const classified = classifyDoorLookupQuery('Searchparty MAIN');
    expect(classified).toEqual({ mode: 'search', query: 'searchparty main' });
  });

  it('finds a paid order by a partial name, case-insensitively', async () => {
    const group = await order({
      eventId: EVENT, ticketTypeId: TYPE,
      name: 'R4 Searchparty Main', email: `r4.main.${serial}@example.invalid`, quantity: 2,
    });
    const byName = await search('searchparty MAIN');
    const found = byName.find((entry) => entry.orderReference === group.reference);
    expect(found).toBeDefined();
    expect(found!.customerName).toBe('R4 Searchparty Main');
    expect(found!.ticketCount).toBe(2);
    expect(found!.tickets.map((ticket) => ticket.reference)).toEqual(group.ticketRefs);
    for (const ticket of found!.tickets) {
      expect(ticket.eligibility).toBe('issued');
      expect(ticket.checkedInAt).toBeNull();
      expect(ticket.ticketType).toBe('General Admission');
    }
    // Exact-case and mixed-case fragments hit the same order.
    const lower = await search('searchparty main');
    expect(lower.some((entry) => entry.orderReference === group.reference)).toBe(true);
  });

  it('finds the same order by an email fragment', async () => {
    const tag = `booker${100 + serial}`; // stable across id-generation bumps
    const email = `r4.${tag}@example.invalid`;
    const group = await order({ eventId: EVENT, ticketTypeId: TYPE, name: `R4 ${tag}`, email });
    const byEmail = await search(email.toUpperCase());
    expect(byEmail.map((entry) => entry.orderReference)).toContain(group.reference);
    const fragment = await search(tag);
    expect(fragment.map((entry) => entry.orderReference)).toContain(group.reference);
  });

  it('never returns the same buyer’s orders for a different gig', async () => {
    const here = await order({
      eventId: EVENT, ticketTypeId: TYPE,
      name: 'R4 Twogigs Here', email: `r4.twogigs.${serial}@example.invalid`,
    });
    const there = await order({
      eventId: OTHER_EVENT, ticketTypeId: OTHER_TYPE,
      name: 'R4 Twogigs Here', email: `r4.twogigs.${serial}@example.invalid`,
    });
    const onThisGig = await search('twogigs here');
    const refs = onThisGig.map((entry) => entry.orderReference);
    expect(refs).toContain(here.reference);
    expect(refs).not.toContain(there.reference);
    const onThatGig = await search('twogigs here', OTHER_EVENT);
    expect(onThatGig.map((entry) => entry.orderReference)).toEqual([there.reference]);
  });

  it('surfaces partially_refunded orders for manual review and refunded ones as not valid; unpaid stays out', async () => {
    // AMP-R5 changed the partial case on purpose: a partially refunded
    // order still holds valid stock, and the door MUST see it — as
    // manual_review_required, the same verdict the scanner gives.
    const refunded = await order({
      eventId: EVENT, ticketTypeId: TYPE,
      name: 'R4 Gonehome One', email: `r4.gone.${serial}@example.invalid`, quantity: 2,
    });
    await setStatus(refunded.orderId, 'refunded');
    const partial = await order({
      eventId: EVENT, ticketTypeId: TYPE,
      name: 'R4 Gonehome Two', email: `r4.gone.${serial + 9000}@example.invalid`,
    });
    await setStatus(partial.orderId, 'partially_refunded');
    const pending = await order({
      eventId: EVENT, ticketTypeId: TYPE,
      name: 'R4 Gonehome Three', email: `r4.gone.${serial + 18000}@example.invalid`, paid: false,
    });
    const results = await search('gonehome');
    const refs = results.map((entry) => entry.orderReference);
    // Fully refunded orders are shown so the door sees why, never admittable.
    expect(refs).toContain(refunded.reference);
    const refundedOrder = results.find((entry) => entry.orderReference === refunded.reference)!;
    expect(refundedOrder.orderStatus).toBe('refunded');
    expect(refundedOrder.tickets).toHaveLength(2);
    for (const ticket of refundedOrder.tickets) {
      expect(ticket.eligibility).toBe('not_eligible');
    }
    expect(refs).toContain(partial.reference);
    expect(refs).not.toContain(pending.reference);
    const partialOrder = results.find((entry) => entry.orderReference === partial.reference)!;
    expect(partialOrder.orderStatus).toBe('partially_refunded');
    for (const ticket of partialOrder.tickets) {
      expect(ticket.eligibility).toBe('manual_review_required');
    }
    // Sanity: the filter is the order status, not the search itself.
    const restored = await order({
      eventId: EVENT, ticketTypeId: TYPE,
      name: 'R4 Gonehome Four', email: `r4.gone.${serial + 27000}@example.invalid`,
    });
    expect((await search('gonehome')).map((entry) => entry.orderReference)).toContain(restored.reference);
  });

  it('matches names and emails accent-insensitively, both directions', async () => {
    // SQLite's lower() is ASCII-only; the fold happens in JS now, so an
    // ASCII fragment finds the accented buyer and an accented fragment
    // finds the ASCII one.
    const zoe = await order({
      eventId: EVENT, ticketTypeId: TYPE,
      name: 'Zoë Fielding', email: `r5.fielding.${serial}@example.invalid`,
    });
    expect((await search('zoe fielding')).map((e) => e.orderReference)).toContain(zoe.reference);
    expect((await search('Zoë FIELDING')).map((e) => e.orderReference)).toContain(zoe.reference);

    const jose = await order({
      eventId: EVENT, ticketTypeId: TYPE,
      name: 'Jose Ascii', email: `jose.${serial}@example.invalid`,
    });
    // accented fragment -> ASCII email (the query side is folded too)
    expect((await search('josé')).map((e) => e.orderReference)).toContain(jose.reference);
    // plain fragment finds it as normal
    expect((await search('jose.')).map((e) => e.orderReference)).toContain(jose.reference);

    const muller = await order({
      eventId: EVENT, ticketTypeId: TYPE,
      name: 'Anna Müller', email: `r5.muller.${serial}@example.invalid`,
    });
    expect((await search('muller')).map((e) => e.orderReference)).toContain(muller.reference);
    // Case-insensitivity of the fold: the fragment arrives already
    // lowercased from the classifier, the stored name is not.
    const booth = await order({
      eventId: EVENT, ticketTypeId: TYPE,
      name: 'THE BOOTH FAMILY', email: `r5.booth.${serial}@example.invalid`,
    });
    expect((await search('booth family')).map((e) => e.orderReference)).toContain(booth.reference);
  });

  it('caps results at twenty orders', async () => {
    const stamp = `r4cap${serial}`;
    for (let index = 0; index < 22; index += 1) {
      await order({
        eventId: EVENT, ticketTypeId: TYPE,
        name: `R4 Capgroup ${stamp}`, email: `${stamp}.${index}@example.invalid`,
      });
    }
    const results = await search(stamp);
    expect(results.length).toBe(20);
  });

  it('admitting one ticket of a group leaves the others unused, with the time shown', async () => {
    const group = await order({
      eventId: EVENT, ticketTypeId: TYPE,
      name: 'R4 Splitgroup Arriving Late', email: `r4.split.${serial}@example.invalid`, quantity: 3,
    });
    const [first, ...rest] = group.ticketRefs;

    const admitted = await checkIn().manual(first!, EVENT, 'door@example.invalid');
    expect(admitted.outcome).toBe('admitted');

    const [foundOrder] = (await search('splitgroup')).filter((entry) => entry.orderReference === group.reference);
    expect(foundOrder).toBeDefined();
    expect(foundOrder!.ticketCount).toBe(3);
    const used = foundOrder!.tickets.find((ticket) => ticket.reference === first);
    expect(used?.eligibility).toBe('already_checked_in');
    expect(used?.checkedInAt).toBe(NOW.toISOString());
    for (const reference of rest) {
      const untouched = foundOrder!.tickets.find((ticket) => ticket.reference === reference);
      expect(untouched?.eligibility).toBe('issued');
      expect(untouched?.checkedInAt).toBeNull();
    }

    // The rest of the group can still be admitted, one at a time.
    expect((await checkIn().manual(rest[0]!, EVENT, 'door@example.invalid')).outcome).toBe('admitted');
  });

  it('exact references keep the original flat ticket list', async () => {
    const group = await order({
      eventId: EVENT, ticketTypeId: TYPE,
      name: 'R4 Flatref Buyer', email: `r4.flat.${serial}@example.invalid`,
    });
    const tickets = await checkIn().lookup(EVENT, group.reference);
    expect(tickets).toHaveLength(1);
    expect(tickets[0]!.orderReference).toBe(group.reference);
    expect(tickets[0]!.eligibility).toBe('issued');
  });
});
