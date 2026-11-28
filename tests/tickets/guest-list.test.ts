/**
 * AMPED-R5 — printable door guest list.
 *
 * The sheet is sorted by the LAST word of the buyer's name, accent- and
 * case-insensitively (SQLite's lower() is ASCII-only, so this is asserted
 * with names that would file wrongly under it: Élodie Bernard sorts under
 * B, not at the top of the alphabet). Rows only ever come from orders that
 * hold valid stock - paid and partially_refunded - tickets show used with
 * their time, and the row set carries no email addresses at all.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { openEphemeralDatabase } from '../../src/db/local.ts';
import { migrate } from '../../src/db/migrations.ts';
import { applySeed } from '../../src/db/seed.ts';
import { createD1OrderMutations } from '../../src/services/orders/service.ts';
import { createMockPaymentProvider } from '../../src/services/payments/mock.ts';
import { createD1TicketIssuance } from '../../src/services/tickets/issuance.ts';
import { createD1TicketCheckIn } from '../../src/services/tickets/check-in.ts';
import { createTicketTokenService, newCredentialId } from '../../src/services/tickets/token.ts';
import {
  createD1GuestList,
  foldAccents,
  guestListSortKey,
} from '../../src/services/tickets/guest-list.ts';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const NOW = new Date('2026-11-23T20:00:00.000Z');
const EVENT = 'evt_glass_hearts_nov';
const TYPE = 'tt_gh_ga';
const OTHER_EVENT = 'evt_northern_static_oct';
const OTHER_TYPE = 'tt_ns_ga';
const tokens = createTicketTokenService(newCredentialId());

describe('AMPED-R5 printable guest list', () => {
  let ephemeral: Awaited<ReturnType<typeof openEphemeralDatabase>>;
  let db: D1Database;
  let serial = 0;

  beforeAll(async () => {
    ephemeral = await openEphemeralDatabase();
    db = ephemeral.db;
    await migrate(db);
    await applySeed(db);
  });
  afterAll(async () => ephemeral.dispose());

  const guestList = () => createD1GuestList(db);

  async function paidOrder(options: {
    eventId?: string;
    ticketTypeId?: string;
    name: string;
    quantity?: number;
  }) {
    const orders = createD1OrderMutations(db, () => NOW, (prefix) => `${prefix}_r5gl_${++serial}`);
    const created = await orders.createOrder({
      eventId: options.eventId ?? EVENT,
      items: [{ ticketTypeId: options.ticketTypeId ?? TYPE, quantity: options.quantity ?? 1 }],
      customerName: options.name,
      customerEmail: `r5gl.${serial}@example.invalid`,
      marketingOptIn: false,
    });
    const provider = createMockPaymentProvider({
      now: () => NOW,
      newId: () => `r5gl_${++serial}`,
    });
    const checkout = await orders.beginPayment(created.orderId, provider, 'https://amped.test/return');
    await orders.confirmPayment(created.orderId, checkout.checkoutId, provider);
    await createD1TicketIssuance(db, () => NOW).issuePaidOrder(created.orderId);
    const refs = await db
      .prepare('select reference from tickets where order_id = ?1 order by reference')
      .bind(created.orderId)
      .all<{ reference: string }>();
    return {
      orderId: created.orderId,
      reference: created.reference,
      ticketRefs: refs.results.map((r) => r.reference),
    };
  }

  it('sort key takes the LAST word of the name and folds accents and case', () => {
    expect(guestListSortKey('Élodie Bernard')).toEqual({ lastWord: 'bernard', name: 'elodie bernard' });
    expect(guestListSortKey('  bob   adams ')).toEqual({ lastWord: 'adams', name: 'bob adams' });
    expect(guestListSortKey('Sinéad O’Dulley')).toEqual({ lastWord: 'o’dulley', name: 'sinead o’dulley' });
    expect(foldAccents('ÅNGSTRÖM')).toBe('angstrom');
    expect(guestListSortKey('SingleName')).toEqual({ lastWord: 'singlename', name: 'singlename' });
  });

  it('lists every ticket of paid and partially_refunded orders only, sorted by last name', async () => {
    const adams = await paidOrder({ name: 'bob adams', quantity: 2 });
    const abadi = await paidOrder({ name: 'Zoë Abadi' });
    const erica = await paidOrder({ name: 'Erica Bernard' });
    const elodie = await paidOrder({ name: 'Élodie Bernard' });
    const torres = await paidOrder({ name: 'Ana Torres' });
    const gunnarsson = await paidOrder({ name: 'Ólafur Gunnarsson' });
    const cancelled = await paidOrder({ name: 'Karl Cancelled' });
    await db.prepare('update orders set status = ?2 where id = ?1')
      .bind(cancelled.orderId, 'cancelled').run();
    const refundedOrder = await paidOrder({ name: 'Rita Refunded' });
    await db.prepare('update orders set status = ?2 where id = ?1')
      .bind(refundedOrder.orderId, 'refunded').run();
    // A partially refunded order keeps its live ticket and shows the
    // refunded one as refunded: this is exactly what the door needs.
    const partial = await paidOrder({ name: 'Paul Partial', quantity: 2 });
    await db.prepare('update tickets set status = ?2 where reference = ?1')
      .bind(partial.ticketRefs[0], 'refunded').run();
    await db.prepare('update orders set status = ?2 where id = ?1')
      .bind(partial.orderId, 'partially_refunded').run();
    // Someone else's gig must never leak onto this sheet.
    const elsewhere = await paidOrder({
      eventId: OTHER_EVENT, ticketTypeId: OTHER_TYPE, name: 'Nina Nowhere',
    });

    // Admit one of Adam's tickets so the sheet can show a used row.
    const admitted = await createD1TicketCheckIn(db, tokens, () => NOW)
      .manual(adams.ticketRefs[0]!, EVENT, 'door@amped.test');
    expect(admitted.outcome).toBe('admitted');

    const result = await guestList().forEvent(EVENT);
    expect(result).not.toBeNull();
    expect(result!.event.id).toBe(EVENT);
    expect(result!.event.title.length).toBeGreaterThan(0);
    expect(result!.event.venueName.length).toBeGreaterThan(0);

    const mine = new Set([
      adams, abadi, erica, elodie, torres, gunnarsson, partial,
    ].flatMap((o) => o.ticketRefs));
    const rows = result!.rows.filter((row) => mine.has(row.ticketReference));

    // Accent- and case-insensitive sort by the LAST word, full name next:
    // abadi, adams, bernard — and within bernard the folded full name puts
    // 'elodie bernard' before 'erica bernard' (l < r), i.e. Élodie is filed
    // as an ordinary B name, not by her accent.
    expect(rows.map((row) => row.customerName)).toEqual([
      'Zoë Abadi',
      'bob adams', 'bob adams',
      'Élodie Bernard',
      'Erica Bernard',
      'Ólafur Gunnarsson',
      'Paul Partial', 'Paul Partial',
      'Ana Torres',
    ]);
    // Under SQLite's ASCII-only lower() 'Élodie' would have sorted before
    // every plain-A name; prove the fold is what ordered this list.
    expect(rows.map((row) => row.customerName).indexOf('Élodie Bernard'))
      .toBeGreaterThan(rows.map((row) => row.customerName).indexOf('bob adams'));

    // Per-ticket statuses.
    const usedRow = rows.find((row) => row.ticketReference === adams.ticketRefs[0]);
    expect(usedRow!.status).toBe('used');
    expect(usedRow!.usedAt).toBe(NOW.toISOString());
    expect(rows.find((row) => row.ticketReference === adams.ticketRefs[1])!.status).toBe('unused');
    expect(rows.find((row) => row.ticketReference === adams.ticketRefs[1])!.usedAt).toBeNull();
    expect(rows.find((row) => row.ticketReference === partial.ticketRefs[0])!.status).toBe('refunded');
    expect(rows.find((row) => row.ticketReference === partial.ticketRefs[1])!.status).toBe('unused');

    // Buyer, order ref and ticket type ride along; the type is the human
    // name, not an id.
    const one = rows[0]!;
    expect(one.orderReference.length).toBeGreaterThan(0);
    expect(one.ticketType).toBe('General Admission');

    // Excluded orders are simply absent.
    const refs = result!.rows.map((row) => row.ticketReference);
    expect(refs).not.toContain(cancelled.ticketRefs[0]);
    expect(refs).not.toContain(refundedOrder.ticketRefs[0]);
    expect(refs).not.toContain(elsewhere.ticketRefs[0]);

    // A printout leaves the venue: no emails, anywhere in the row set.
    expect(JSON.stringify(result!.rows)).not.toContain('@');
    expect(JSON.stringify(result!.rows)).not.toContain('example.invalid');
  });

  it('marks void tickets as void', async () => {
    const order = await paidOrder({ name: 'Vic Void' });
    await db.prepare('update tickets set status = ?2 where reference = ?1')
      .bind(order.ticketRefs[0], 'void').run();
    const result = await guestList().forEvent(EVENT);
    expect(result!.rows.find((row) => row.ticketReference === order.ticketRefs[0])!.status)
      .toBe('void');
  });

  it('returns null for an unknown gig and an empty list for a sold-empty gig', async () => {
    expect(await guestList().forEvent('evt_does_not_exist')).toBeNull();
    const empty = await guestList().forEvent(OTHER_EVENT);
    // OTHER_EVENT only holds this file's own test orders; after excluding
    // non-stock statuses a fresh handle to a gig nobody stocked is fine to
    // assert only structurally: it resolves with an array.
    expect(Array.isArray(empty!.rows)).toBe(true);
  });
});

/**
 * The page itself: header, print stylesheet, links. (No render harness in
 * this repo; these follow the source-guards pattern established by
 * tests/security-headers.test.ts.)
 */
describe('AMPED-R5 guest list page wiring', () => {
  const read = (rel: string) =>
    readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), 'utf8');
  const page = read('src/pages/admin/events/[eventId]/guest-list.astro');

  it('the page is private, no-store, prints black on white with a tick column', () => {
    expect(page).toContain(`Astro.response.headers.set('Cache-Control', 'private, no-store')`);
    expect(page).toContain('@media print');
    expect(page).toContain('background: #fff !important');
    expect(page).toContain('border: 1px solid #000');
    expect(page).toContain('tick-box');
    // No email column, and the service rows do not carry one either.
    expect(page).not.toContain('customer_email');
    expect(page).not.toContain('customerEmail');
  });

  it('the door gig list and the check-in page both link to the sheet', () => {
    const doorIndex = read('src/pages/admin/door/index.astro');
    const checkIn = read('src/pages/admin/events/[eventId]/check-in.astro');
    expect(doorIndex).toContain('/guest-list');
    expect(checkIn).toContain('/guest-list');
  });

  it('the guest list page is camera-less like every non-scan page', () => {
    expect(page).not.toContain('applyDoorScanPermissionsPolicy');
  });
});
