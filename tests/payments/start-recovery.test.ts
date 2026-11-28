/**
 * AMPED-R5 - interrupted checkout-start recovery.
 *
 * `startHostedCheckout` leaves an order `pending` with no provider reference
 * when SumUp's create call fails in a NON-definitive way. These tests drive
 * the scheduled pass that resolves exactly those orders, offline, against a
 * real ephemeral D1 and a URL-routed fake SumUp transport.
 *
 * What these tests are really defending:
 *  - the pass can only READ SumUp (every captured call is a GET; create is
 *    also unreachable by typing via SumUpCheckoutReads);
 *  - a hosted URL is exposed only through the same atomic capacity gate as
 *    the original start, never when the basket no longer fits;
 *  - one writer to paid survives a race with a real webhook request;
 *  - an unreadable response is "unknown", never "no checkout exists" - a
 *    misread can never cancel an order, and only a definitive empty list
 *    plus real age can;
 *  - cancelled orders never receive tickets.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { openEphemeralDatabase } from '../../src/db/local.ts';
import { migrate } from '../../src/db/migrations.ts';
import { applySeed } from '../../src/db/seed.ts';
import {
  createD1OrderMutations,
  type CheckoutInput,
  type OrderMutationService,
} from '../../src/services/orders/service.ts';
import { createSumUpClient } from '../../src/services/payments/sumup/client.ts';
import { createSumUpPaymentVerifier } from '../../src/services/payments/sumup/verification.ts';
import { createSumUpPaymentProvider } from '../../src/services/payments/sumup/provider.ts';
import { createD1DiscrepancyStore } from '../../src/services/payments/discrepancies.ts';
import { createD1TicketIssuance } from '../../src/services/tickets/issuance.ts';
import { PaymentConfigurationError } from '../../src/services/payments/sumup/types.ts';
import {
  recoverInterruptedCheckoutStarts,
  type StartRecoveryOptions,
} from '../../src/services/payments/start-recovery.ts';
import type { PaymentProvider } from '../../src/services/contracts.ts';
import * as fixtures from './fixtures.ts';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

/** The webhook route and the scheduled task reach the app through index. */
const hoisted = vi.hoisted(() => ({
  verification: null as null | (() => unknown),
  startRecovery: null as null | (() => unknown),
}));

vi.mock('@/services/index.ts', () => ({
  getSumUpVerification: () => {
    if (!hoisted.verification) throw new PaymentConfigurationError();
    return hoisted.verification();
  },
  getPaymentStartRecovery: () => {
    if (!hoisted.startRecovery) throw new PaymentConfigurationError();
    return hoisted.startRecovery();
  },
  // Not under test here: skipped exactly as an unconfigured runtime skips
  // them, which also proves a skipped pass never fails the run.
  getPaymentReconciliation: () => {
    throw new PaymentConfigurationError();
  },
  getPaymentDiscrepancyDetection: () => {
    throw new PaymentConfigurationError();
  },
  getReservationMaintenance: () => ({
    expireDueReservations: async () => ({ expired: 0 }),
  }),
  getTicketIssuance: () => ({
    recoverPending: async () => ({ examined: 0, issued: 0, completed: 0, failures: 0 }),
  }),
  getTicketCredentials: () => ({
    recoverMissing: async () => ({ examined: 0, created: 0, failures: 0 }),
  }),
  getEmailDeliveryPass: () => ({
    run: async () => ({
      intents: { examined: 0, created: 0, failures: 0 },
      leasesRequeued: 0,
      identified: 0,
      attempted: 0,
      accepted: 0,
      retryable: 0,
      permanentFailures: 0,
      ambiguous: 0,
      transport: null,
    }),
  }),
}));

const { POST } = await import('../../src/pages/api/webhooks/sumup.ts');
const { runScheduledTasks } = await import('../../src/worker/scheduled.ts');

const FIXED_NOW = new Date('2026-11-05T10:00:00.000Z');
const FUTURE_ISO = new Date(FIXED_NOW.getTime() + 30 * 60_000).toISOString();
const EVENT = 'evt_glass_hearts_nov';
const TYPE = 'tt_gh_ga';
const RETURN_URL = 'https://amped.test/checkout/return';
const MERCHANT = fixtures.FAKE_MERCHANT_CODE;
const MINUTE = 60_000;

let database: Awaited<ReturnType<typeof openEphemeralDatabase>>;
let db: D1Database;
let counter = 0;

// == fakes ==================================================================

interface Handlers {
  list: (reference: string) => Response;
  get: (id: string) => Response;
}

/**
 * A fake SumUp transport routed by URL, not by call order: two concurrent
 * passes and a webhook may interleave their requests freely, and each must
 * still get the answer that belongs to it.
 */
function routed(handlers: Handlers) {
  const urls: string[] = [];
  const methods: string[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    urls.push(url);
    methods.push((init?.method ?? 'GET').toUpperCase());
    const reference = /[?&]checkout_reference=([^&]+)/.exec(url)?.[1];
    if (reference !== undefined) return handlers.list(decodeURIComponent(reference));
    return handlers.get(decodeURIComponent(url.slice(url.lastIndexOf('/') + 1)));
  }) as typeof fetch;
  return { impl, urls: () => urls, methods: () => methods };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const emptyList = (): Response => jsonResponse({ items: [] });
const notFound = (): Response => jsonResponse(fixtures.ERROR_404, 404);

function listItem(
  checkoutId: string,
  reference: string,
  status: string,
  totalInPence: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: checkoutId,
    status,
    checkout_reference: reference,
    amount: totalInPence / 100,
    currency: 'GBP',
    merchant_code: MERCHANT,
    valid_until: FUTURE_ISO,
    hosted_checkout_url: fixtures.FAKE_HOSTED_URL,
    transactions: [],
    ...overrides,
  };
}

/** A retrieved PAID payload that passes every correlation check. */
function paidGet(checkoutId: string, reference: string, totalInPence: number): Record<string, unknown> {
  return listItem(checkoutId, reference, 'PAID', totalInPence, {
    transactions: [
      { id: `txn_${checkoutId}`, status: 'SUCCESSFUL', timestamp: '2026-11-05T09:30:00.000Z' },
    ],
  });
}

// == order scaffolding ======================================================

function ordersService(): OrderMutationService {
  return createD1OrderMutations(db, () => FIXED_NOW, (prefix) => `${prefix}_sr${++counter}`);
}

function checkoutInput(label: string): CheckoutInput {
  return {
    eventId: EVENT,
    items: [{ ticketTypeId: TYPE, quantity: 2 }],
    customerName: `Recovery Probe ${label}`,
    customerEmail: `recovery-${label}@example.com`,
    marketingOptIn: false,
  };
}

interface Harness {
  deps: StartRecoveryOptions;
  service: OrderMutationService;
  transport: ReturnType<typeof routed>;
  logs: Array<Record<string, unknown>>;
}

function harness(handlers: Handlers): Harness {
  const transport = routed(handlers);
  const service = ordersService();
  const client = createSumUpClient({
    apiKey: fixtures.FAKE_API_KEY,
    merchantCode: MERCHANT,
    fetchImpl: transport.impl,
    sleep: async () => {},
  });
  const verifier = createSumUpPaymentVerifier({
    client,
    merchantCode: MERCHANT,
    orders: service,
    now: () => FIXED_NOW,
  });
  const logs: Array<Record<string, unknown>> = [];
  const deps: StartRecoveryOptions = {
    orders: service,
    reads: client,
    verifier,
    store: createD1DiscrepancyStore(db),
    merchantCode: MERCHANT,
    fulfilment: createD1TicketIssuance(db, () => FIXED_NOW),
    now: () => FIXED_NOW,
    log: (event, detail) => logs.push({ event, ...detail }),
  };
  return { deps, service, transport, logs };
}

/** A `pending` order with no reference, as old as the test needs. */
async function agedOrder(ageMs: number, service: OrderMutationService) {
  const created = await service.createOrder(checkoutInput(`s${++counter}`));
  await backdate(created.orderId, ageMs);
  return created;
}

async function backdate(orderId: string, ageMs: number): Promise<void> {
  const at = new Date(FIXED_NOW.getTime() - ageMs).toISOString();
  await db
    .prepare('update orders set created_at = ?1, updated_at = ?1 where id = ?2')
    .bind(at, orderId)
    .run();
}

/**
 * The real start path with the real SumUp provider, whose create POST dies
 * in a NON-definitive way: the exact state this pass exists to resolve.
 */
async function interruptedStart(service: OrderMutationService) {
  counter += 1;
  const key = `srk-attempt-${counter}`;
  const provider: PaymentProvider = createSumUpPaymentProvider({
    apiKey: fixtures.FAKE_API_KEY,
    merchantCode: MERCHANT,
    fetchImpl: (async () => {
      throw new TypeError('network unreachable');
    }) as typeof fetch,
    now: () => FIXED_NOW,
    sleep: async () => {},
  });
  const start = await service.startHostedCheckout(checkoutInput(`i${counter}`), provider, RETURN_URL, key);
  expect(start).toEqual({ state: 'pending', reference: expect.any(String) });
  const reference = (start as { reference: string }).reference;
  const row = await db
    .prepare('select id from orders where reference = ?1')
    .bind(reference)
    .first<{ id: string }>();
  if (!row) throw new Error('interrupted start left no order behind');
  return { key, orderId: row.id, reference };
}

// == database assertions ====================================================

async function orderRow(id: string): Promise<Record<string, unknown> | null> {
  return db
    .prepare(
      'select reference, status, payment_reference, hosted_checkout_url, reservation_expires_at, total_in_pence ' +
        'from orders where id = ?',
    )
    .bind(id)
    .first<Record<string, unknown>>();
}

async function countAudits(orderId: string, action: string): Promise<number> {
  const row = await db
    .prepare('select count(*) as n from audit_log where entity_id = ?1 and action = ?2')
    .bind(orderId, action)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

async function ticketsFor(orderId: string): Promise<number> {
  const row = await db
    .prepare('select count(*) as n from tickets where order_id = ?1')
    .bind(orderId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

async function discrepanciesFor(orderId: string) {
  return db
    .prepare(
      'select kind, identity_key, provider_amount_in_pence, transaction_id from payment_discrepancies where order_id = ?1',
    )
    .bind(orderId)
    .all<Record<string, unknown>>();
}

async function liveDemand(): Promise<number> {
  const row = await db
    .prepare(
      "select coalesce(sum(oi.quantity), 0) as n from order_items oi join orders o on o.id = oi.order_id " +
        "where oi.ticket_type_id = ?1 and (o.status in ('paid', 'partially_refunded') " +
        "or (o.status = 'awaiting_payment' and julianday(o.reservation_expires_at) > julianday(?2)))",
    )
    .bind(TYPE, FIXED_NOW.toISOString())
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/** Hold the whole remaining stock of the type with fresh awaiting orders. */
async function crowdOutStock(service: OrderMutationService): Promise<void> {
  const demand = await liveDemand();
  // demand + 4: the two 2-seat holds below fit exactly, so the candidate's
  // own 2-seat basket is the one that no longer fits.
  await db.prepare('update ticket_types set capacity = ?1 where id = ?2').bind(demand + 4, TYPE).run();
  for (let i = 0; i < 2; i += 1) {
    const other = await service.createOrder(checkoutInput(`crowd${++counter}`));
    const stub: PaymentProvider = {
      name: 'sumup',
      createCheckout: async () => ({
        checkoutId: `chk-crowd-${counter}`,
        redirectUrl: 'https://checkout.sumup.com/pay/stub',
        expiresAt: FUTURE_ISO,
      }),
      confirm: async () => ({ status: 'pending' as const }),
      verifyWebhook: async () => null,
    };
    await service.beginPayment(other.orderId, stub, RETURN_URL);
  }
}

async function restoreStock(): Promise<void> {
  await db.prepare('update ticket_types set capacity = 9999 where id = ?1').bind(TYPE).run();
}

// == suite ==================================================================

describe('AMPED-R5 interrupted checkout-start recovery', () => {
  beforeAll(async () => {
    database = await openEphemeralDatabase();
    db = database.db;
    await migrate(db);
    await applySeed(db);
    // Seeded orders are not this pass's business; put any pending reference-
    // less seed rows inside the grace window so candidate sets are exact.
    await db
      .prepare("update orders set created_at = ?1 where status = 'pending' and payment_reference is null")
      .bind(FIXED_NOW.toISOString())
      .run();
    await restoreStock();
  });

  afterAll(async () => {
    await database.dispose();
  });

  beforeEach(() => {
    hoisted.verification = null;
    hoisted.startRecovery = null;
  });

  afterEach(async () => {
    // Tests deliberately leave unresolved pending orders (left-alone paths);
    // sweep them out of the candidate set so each test sees exactly its own
    // orders. Seeded rows are younger than the grace cutoff, never touched.
    await db
      .prepare(
        'update orders set status = ?3 ' +
          'where status = ?1 and payment_reference is null and created_at <= ?2',
      )
      .bind('pending', new Date(FIXED_NOW.getTime() - 2 * MINUTE).toISOString(), 'cancelled')
      .run();
  });

  it('resolves a mixed batch with exact counters and re-examines nothing twice', async () => {
    let cRef = '';
    const h = harness({
      list: (reference) =>
        reference !== '' && reference === cRef
          ? jsonResponse({ items: [listItem('chk-r5-mixed-c', reference, 'PENDING', 2000)] })
          : emptyList(),
      get: (id) => jsonResponse(paidGet(id, 'never-used', 2000)),
    });
    // A: no checkout, too young to cancel. B: no checkout, old enough.
    // C: an interrupted start whose checkout really does exist at SumUp.
    const a = await agedOrder(3 * MINUTE, h.service);
    await agedOrder(15 * MINUTE, h.service);
    const c = await interruptedStart(h.service);
    await backdate(c.orderId, 3 * MINUTE);
    cRef = c.reference;

    const summary = await recoverInterruptedCheckoutStarts(h.deps);
    expect(summary).toEqual({
      examined: 3,
      found: 1,
      attached: 1,
      paid: 0,
      alreadyPaid: 0,
      cancelled: 1,
      waiting: 1,
      leftAlone: 0,
      ambiguous: 0,
      discrepancies: 0,
      retrievalFailures: 0,
    });

    // C is resumable end-to-end: same hold, same URL, browser can resume.
    const cRow = await orderRow(c.orderId);
    expect(cRow?.status).toBe('awaiting_payment');
    expect(cRow?.payment_reference).toBe('chk-r5-mixed-c');
    expect(cRow?.hosted_checkout_url).toBe(fixtures.FAKE_HOSTED_URL);
    expect(cRow?.reservation_expires_at).toBe(FUTURE_ISO);
    const audit = await db
      .prepare("select actor_email from audit_log where entity_id = ?1 and action = 'order.awaiting_payment'")
      .bind(c.orderId)
      .first<{ actor_email: string }>();
    expect(audit?.actor_email).toBe('system:checkout-start-recovery');
    const poll = await h.service.getCheckoutStatus(c.key, true);
    expect(poll).toEqual({ state: 'pending', reference: c.reference, resumeUrl: fixtures.FAKE_HOSTED_URL });

    // A ages past the cancel line: the same order is decided on a later tick.
    await backdate(a.orderId, 15 * MINUTE);
    const second = await recoverInterruptedCheckoutStarts(h.deps);
    expect(second).toMatchObject({ examined: 1, cancelled: 1, waiting: 0 });
    expect((await orderRow(a.orderId))?.status).toBe('cancelled');

    // And the tick after that has nothing left to examine at all.
    const third = await recoverInterruptedCheckoutStarts(h.deps);
    expect(third.examined).toBe(0);

    // The pass never creates anything at SumUp.
    expect(h.transport.methods().every((method) => method === 'GET')).toBe(true);
    expect(h.transport.urls().every((url) => url.includes('/v0.1/checkouts'))).toBe(true);
  });

  it('cancels a reference-less pending order SumUp never saw, and the browser poll reports failed', async () => {
    const h = harness({ list: emptyList, get: notFound });
    const { key, orderId } = await interruptedStart(h.service);
    await backdate(orderId, 15 * MINUTE);
    const reference = String((await orderRow(orderId))?.reference);

    const summary = await recoverInterruptedCheckoutStarts(h.deps);
    expect(summary.cancelled).toBe(1);

    expect((await orderRow(orderId))?.status).toBe('cancelled');
    expect(await countAudits(orderId, 'order.cancelled')).toBe(1);
    // End-to-end for the customer: the poll says failed, so TicketPanel
    // forgets the attempt and a fresh checkout becomes possible.
    expect(await h.service.getCheckoutStatus(key)).toEqual({ state: 'failed', reference });
    // And a cancelled order can never be issued tickets afterwards.
    const issuance = await h.deps.fulfilment!.issuePaidOrder(orderId);
    expect(issuance).not.toHaveProperty('error');
    expect(await ticketsFor(orderId)).toBe(0);
    expect(await countAudits(orderId, 'order.paid')).toBe(0);
    expect(h.transport.methods().every((method) => method === 'GET')).toBe(true);
  });

  it('reads the documented bare-array list response (SumUp API reference shape)', async () => {
    let ref = '';
    const h = harness({
      list: (reference) =>
        reference === ref ? jsonResponse([listItem('chk-r5-bare', reference, 'FAILED', 2000)]) : jsonResponse([]),
      get: (id) => jsonResponse({ id, status: 'PENDING', transactions: [] }),
    });
    const order = await agedOrder(3 * MINUTE, h.service);
    ref = String((await orderRow(order.orderId))?.reference);
    const summary = await recoverInterruptedCheckoutStarts(h.deps);
    expect(summary.found).toBe(1);
    expect(summary.cancelled).toBe(1);
    expect((await orderRow(order.orderId))?.status).toBe('cancelled');
  });

  it('cancels when SumUp reports FAILED or EXPIRED, and issues no tickets', async () => {
    const h = harness({
      list: (reference) => {
        const status = reference === failedRef ? 'FAILED' : reference === expiredRef ? 'EXPIRED' : '';
        if (status === '') return emptyList();
        return jsonResponse({ items: [listItem(`chk-r5-${status}`, reference, status, 2000)] });
      },
      get: (id) => jsonResponse({ id, status: 'PENDING', transactions: [] }),
    });
    let failedRef = '';
    let expiredRef = '';
    const first = await agedOrder(3 * MINUTE, h.service);
    const second = await agedOrder(3 * MINUTE, h.service);
    failedRef = String((await orderRow(first.orderId))?.reference);
    expiredRef = String((await orderRow(second.orderId))?.reference);

    const summary = await recoverInterruptedCheckoutStarts(h.deps);
    expect(summary.cancelled).toBe(2);
    expect(summary.found).toBe(2);
    expect((await orderRow(first.orderId))?.status).toBe('cancelled');
    expect((await orderRow(second.orderId))?.status).toBe('cancelled');
    expect(await countAudits(first.orderId, 'order.cancelled')).toBe(1);
    expect(await countAudits(second.orderId, 'order.cancelled')).toBe(1);
    expect(await ticketsFor(first.orderId)).toBe(0);
    void h;
  });

  it('credits a found PAID order exactly once across two concurrent passes', async () => {
    const checkoutId = 'chk-r5-race';
    const h = harness({
      list: (reference) =>
        reference === paidRef
          ? jsonResponse({ items: [listItem(checkoutId, reference, 'PAID', 2000)] })
          : emptyList(),
      get: (id) => jsonResponse(paidGet(id, paidRef, 2000)),
    });
    let paidRef = '';
    const { orderId } = await agedOrder(3 * MINUTE, h.service);
    paidRef = String((await orderRow(orderId))?.reference);

    const [a, b] = await Promise.all([
      recoverInterruptedCheckoutStarts(h.deps),
      recoverInterruptedCheckoutStarts(h.deps),
    ]);
    expect(a.paid + b.paid).toBe(1);
    expect(a.alreadyPaid + b.alreadyPaid).toBe(1);
    expect(a.discrepancies + b.discrepancies).toBe(0);
    expect((await orderRow(orderId))?.status).toBe('paid');
    expect(await countAudits(orderId, 'order.paid')).toBe(1);
    // Real fulfilment runs from both passes and issues exactly two tickets.
    expect(await ticketsFor(orderId)).toBe(2);
    expect((await discrepanciesFor(orderId)).results).toHaveLength(0);
  });

  it('a concurrent real webhook still wins exactly once against the pass', async () => {
    const checkoutId = 'chk-r5-webhook';
    const h = harness({
      list: (reference) =>
        reference === paidRef
          ? jsonResponse({ items: [listItem(checkoutId, reference, 'PAID', 2000)] })
          : emptyList(),
      get: (id) => jsonResponse(paidGet(id, paidRef, 2000)),
    });
    let paidRef = '';
    const { orderId } = await agedOrder(3 * MINUTE, h.service);
    paidRef = String((await orderRow(orderId))?.reference);

    // The route reaches the app through the same seams as the scheduled pass.
    hoisted.verification = () => ({
      orders: h.service,
      verifier: h.deps.verifier,
      fulfilment: h.deps.fulfilment,
    });
    const webhook = (POST as (ctx: { request: Request }) => Promise<Response>)(
      {
        request: new Request('https://amped.test/api/webhooks/sumup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ event_type: 'CHECKOUT_STATUS_CHANGED', id: checkoutId }),
        }),
      },
    );

    const [response] = await Promise.all([webhook, recoverInterruptedCheckoutStarts(h.deps)]);
    expect([204]).toContain(response.status);
    expect((await orderRow(orderId))?.status).toBe('paid');
    // One writer to paid, whichever side won the race.
    expect(await countAudits(orderId, 'order.paid')).toBe(1);
    expect(await ticketsFor(orderId)).toBe(2);
  });

  it('records discrepancy evidence for PAID money that no longer fits, and never pays locally', async () => {
    const checkoutId = 'chk-r5-full';
    const h = harness({
      list: (reference) =>
        reference === paidRef
          ? jsonResponse({ items: [listItem(checkoutId, reference, 'PAID', 2000)] })
          : emptyList(),
      get: (id) => jsonResponse(paidGet(id, paidRef, 2000)),
    });
    let paidRef = '';
    const { orderId } = await agedOrder(3 * MINUTE, h.service);
    paidRef = String((await orderRow(orderId))?.reference);
    await crowdOutStock(h.service);

    const summary = await recoverInterruptedCheckoutStarts(h.deps);
    expect(summary.paid).toBe(0);
    expect(summary.discrepancies).toBe(1);
    const row = await orderRow(orderId);
    expect(row?.status).toBe('pending');
    expect(row?.payment_reference).toBeNull();
    expect(row?.hosted_checkout_url).toBeNull();
    const rows = await discrepanciesFor(orderId);
    expect(rows.results).toHaveLength(1);
    expect(rows.results[0]).toMatchObject({ kind: 'paid_after_expiry', transaction_id: `txn_${checkoutId}` });

    // A second tick records the same evidence, not a second row.
    await recoverInterruptedCheckoutStarts(h.deps);
    expect((await discrepanciesFor(orderId)).results).toHaveLength(1);
    await restoreStock();
  });

  it('leaves a found PENDING alone without a URL when the basket no longer fits', async () => {
    const h = harness({
      list: (reference) =>
        reference === stuckRef
          ? jsonResponse({ items: [listItem('chk-r5-stuck', reference, 'PENDING', 2000)] })
          : emptyList(),
      get: (id) => jsonResponse({ id, status: 'PENDING', transactions: [] }),
    });
    let stuckRef = '';
    const { orderId } = await agedOrder(3 * MINUTE, h.service);
    stuckRef = String((await orderRow(orderId))?.reference);
    await crowdOutStock(h.service);

    const summary = await recoverInterruptedCheckoutStarts(h.deps);
    expect(summary.attached).toBe(0);
    const row = await orderRow(orderId);
    expect(row?.status).toBe('pending');
    expect(row?.payment_reference).toBeNull();
    expect(row?.hosted_checkout_url).toBeNull();
    expect(await countAudits(orderId, 'order.awaiting_payment')).toBe(0);
    await restoreStock();
  });

  it('treats unparseable and unknown responses as unknown - never as "no checkout"', async () => {
    const handlers: Handlers = {
      list: () => jsonResponse(fixtures.BAD_JSON),
      get: (id) => jsonResponse({ id, status: 'PENDING', transactions: [] }),
    };
    const h = harness(handlers);
    const { orderId } = await agedOrder(15 * MINUTE, h.service);

    // Old enough to cancel, but the response is unreadable: nothing decided.
    let summary = await recoverInterruptedCheckoutStarts(h.deps);
    expect(summary.retrievalFailures).toBe(1);
    expect(summary.cancelled).toBe(0);
    expect((await orderRow(orderId))?.status).toBe('pending');

    // Readable JSON, wrong shape: still unknown, never "none".
    handlers.list = () => jsonResponse({ everything: 'seems fine' });
    summary = await recoverInterruptedCheckoutStarts(h.deps);
    expect(summary.retrievalFailures).toBe(1);
    expect(summary.cancelled).toBe(0);
    expect((await orderRow(orderId))?.status).toBe('pending');

    // A legacy {body: [...]} envelope is understood: the order recovers.
    const reference = String((await orderRow(orderId))?.reference);
    handlers.list = (ref) =>
      ref === reference ? jsonResponse({ body: [listItem('chk-r5-legacy', ref, 'PENDING', 2000)] }) : emptyList();
    summary = await recoverInterruptedCheckoutStarts(h.deps);
    expect(summary.attached).toBe(1);
    expect((await orderRow(orderId))?.payment_reference).toBe('chk-r5-legacy');
  });

  it('never trusts another reference, and a definitive 404 means no checkout', async () => {
    const h = harness({
      list: (reference) =>
        reference === wrongRef
          ? jsonResponse({ items: [listItem('chk-r5-wrong', 'SOMEONE-ELSES-ORDER', 'PENDING', 2000)] })
          : reference === goneRef
            ? notFound()
            : emptyList(),
      get: (id) => jsonResponse({ id, status: 'PENDING', transactions: [] }),
    });
    let wrongRef = '';
    let goneRef = '';
    const first = await agedOrder(15 * MINUTE, h.service);
    const second = await agedOrder(15 * MINUTE, h.service);
    wrongRef = String((await orderRow(first.orderId))?.reference);
    goneRef = String((await orderRow(second.orderId))?.reference);

    const summary = await recoverInterruptedCheckoutStarts(h.deps);
    expect(summary.found).toBe(0);
    expect(summary.cancelled).toBe(2);
    // The foreign checkout was filtered client-side, not adopted.
    expect((await orderRow(first.orderId))?.payment_reference).toBeNull();
    expect((await orderRow(second.orderId))?.payment_reference).toBeNull();
  });

  it('never interprets several checkouts for one reference', async () => {
    const h = harness({
      list: (reference) =>
        reference === twinRef
          ? jsonResponse({
              items: [
                listItem('chk-r5-twin-1', reference, 'PENDING', 2000),
                listItem('chk-r5-twin-2', reference, 'PENDING', 2000),
              ],
            })
          : emptyList(),
      get: (id) => jsonResponse({ id, status: 'PENDING', transactions: [] }),
    });
    let twinRef = '';
    const { orderId } = await agedOrder(15 * MINUTE, h.service);
    twinRef = String((await orderRow(orderId))?.reference);

    const summary = await recoverInterruptedCheckoutStarts(h.deps);
    expect(summary.ambiguous).toBe(1);
    expect(summary.cancelled).toBe(0);
    expect((await orderRow(orderId))?.status).toBe('pending');
    // Clean up for the wiring tests below: this order stays ambiguous forever.
    await h.service.cancelOrder(orderId);
  });

  it('is wired into the scheduled run and reports its summary', async () => {
    const h = harness({ list: emptyList, get: notFound });
    const { orderId } = await agedOrder(15 * MINUTE, h.service);
    hoisted.startRecovery = () => h.deps;

    const summary = await runScheduledTasks(FIXED_NOW);
    expect(summary.startRecovery).not.toBeNull();
    expect(summary.startRecovery!.cancelled).toBe(1);
    expect(summary.reconciliation).toBeNull();
    expect((await orderRow(orderId))?.status).toBe('cancelled');
  });

  it('is skipped, never fatal, when SumUp is not configured', async () => {
    const summary = await runScheduledTasks(FIXED_NOW);
    expect(summary.startRecovery).toBeNull();
  });
});
