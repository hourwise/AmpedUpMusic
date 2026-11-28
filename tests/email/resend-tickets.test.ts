/**
 * AMPED-R5 - operator ticket resend to a corrected email.
 *
 * The outbox contract this must not break: a delivery row's payload and
 * idempotency key are frozen historical evidence of what was queued (and
 * possibly sent) the first time. A resend therefore creates a NEW row -
 * higher version, `resend:<n>` key, a copy of the frozen payload with only
 * the recipient changed - and never edits the original. Same tickets, same
 * QR codes, no reissue.
 *
 * Service behaviour is tested against a real ephemeral D1 through the full
 * pay → issue → intent pipeline; the route's capability checks are tested
 * with the services module mocked, so a non-operator or an unpaid order is
 * refused at exactly the right layer.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { openEphemeralDatabase } from '../../src/db/local.ts';
import { migrate } from '../../src/db/migrations.ts';
import { applySeed } from '../../src/db/seed.ts';
import { ConflictError, NotFoundError, ValidationError } from '../../src/lib/validation.ts';
import { createD1OrderMutations } from '../../src/services/orders/service.ts';
import { createMockPaymentProvider } from '../../src/services/payments/mock.ts';
import { createD1TicketIssuance } from '../../src/services/tickets/issuance.ts';
import { createD1EmailDeliveries, type EmailDeliveryService } from '../../src/services/email/deliveries.ts';
import {
  createD1TicketResend,
  maskEmail,
  type TicketResendService,
} from '../../src/services/email/resend-tickets.ts';
import {
  isTicketConfirmationPayload,
  ticketConfirmationIdempotencyKey,
  TICKET_CONFIRMATION_MESSAGE_TYPE,
} from '../../src/services/email/render.ts';
import type { EmailDeliveryRow } from '../../src/db/schema.ts';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

/** Route tests swap the whole services module; service tests never read it. */
const route = vi.hoisted(() => ({
  resendCall: null as null | { orderId: string; email: string; actor: string },
  outcome: null as null | { deliveryId: string; version: number; queued: boolean },
  failure: null as null | Error,
  operatorAllowed: true,
  runForOrderCalls: [] as string[],
}));

vi.mock('@/services/index.ts', () => ({
  canRecordRefunds: (email: string | undefined) => route.operatorAllowed && email === 'refunds@amped.test',
  getTicketResend: (): unknown => ({
    resend: async (orderId: string, email: string, actor: string) => {
      route.resendCall = { orderId, email, actor };
      if (route.failure) throw route.failure;
      if (!route.outcome) throw new Error('no outcome configured');
      return route.outcome;
    },
  }),
  getEmailDeliveryPass: () => ({
    run: async () => ({}),
    runForOrder: async (orderId: string) => {
      route.runForOrderCalls.push(orderId);
      return { intent: 'existing' };
    },
  }),
}));

const { POST } = await import('../../src/pages/api/admin/orders/[orderId]/resend-tickets.ts');

const NOW = new Date('2026-11-07T12:00:00.000Z');
const EVENT = 'evt_glass_hearts_nov';
const TYPE = 'tt_gh_ga';

let ephemeral: Awaited<ReturnType<typeof openEphemeralDatabase>>;
let db: D1Database;
let serial = 0;

function deliveries(): EmailDeliveryService {
  return createD1EmailDeliveries(db);
}

function resendService(): TicketResendService {
  return createD1TicketResend(db, () => NOW, (prefix) => `${prefix}_rs${++serial}`);
}

async function paidOrder(quantity = 2, email = `buyer${++serial}@example.invalid`) {
  const orders = createD1OrderMutations(db, () => NOW, (prefix) => `${prefix}_rs${++serial}`);
  const created = await orders.createOrder({
    eventId: EVENT,
    items: [{ ticketTypeId: TYPE, quantity }],
    customerName: 'Resend Buyer',
    customerEmail: email,
    marketingOptIn: false,
  });
  const provider = createMockPaymentProvider({ now: () => NOW, newId: () => `rs_${++serial}` });
  const checkout = await orders.beginPayment(created.orderId, provider, 'https://amped.test/checkout/return');
  await orders.confirmPayment(created.orderId, checkout.checkoutId, provider);
  return created.orderId;
}

/** Paid, ticketed, credentialised, with its original confirmation queued. */
async function queuedOrder(quantity = 2) {
  const orderId = await paidOrder(quantity);
  await createD1TicketIssuance(db, () => NOW).issuePaidOrder(orderId);
  const intent = await deliveries().ensureConfirmationIntent(orderId, NOW);
  expect(intent.outcome).toBe('created');
  return orderId;
}

async function rowFor(orderId: string, version: number): Promise<EmailDeliveryRow | null> {
  return db
    .prepare('select * from email_deliveries where order_id = ?1 and message_type = ?2 and version = ?3')
    .bind(orderId, TICKET_CONFIRMATION_MESSAGE_TYPE, version)
    .first<EmailDeliveryRow>();
}

async function allRows(orderId: string): Promise<EmailDeliveryRow[]> {
  const result = await db
    .prepare('select * from email_deliveries where order_id = ?1 order by version')
    .bind(orderId)
    .all<EmailDeliveryRow>();
  return result.results;
}

async function orderEmail(orderId: string): Promise<string> {
  const row = await db
    .prepare('select customer_email from orders where id = ?1')
    .bind(orderId)
    .first<{ customer_email: string }>();
  return row?.customer_email ?? '';
}

async function emailAudits(orderId: string) {
  const result = await db
    .prepare("select actor_email, summary from audit_log where entity_id = ?1 and action = 'order.email_corrected'")
    .bind(orderId)
    .all<{ actor_email: string; summary: string }>();
  return result.results;
}

async function setStatus(orderId: string, status: string): Promise<void> {
  await db.prepare('update orders set status = ?2 where id = ?1').bind(orderId, status).run();
}

describe('AMPED-R5 ticket resend to a corrected email', () => {
  beforeAll(async () => {
    ephemeral = await openEphemeralDatabase();
    db = ephemeral.db;
    await migrate(db);
    await applySeed(db);
  });

  afterAll(async () => ephemeral.dispose());

  it('queues a new frozen copy for the new recipient and leaves the original untouched', async () => {
    const orderId = await queuedOrder(2);
    const original = (await rowFor(orderId, 1))!;
    const originalPayload = JSON.parse(original.payload);
    const newEmail = 'corrected@example.invalid';

    const result = await resendService().resend(orderId, newEmail, 'ops@amped.test');
    expect(result).toEqual({
      deliveryId: `eml_${orderId}_ticket_confirmation_v2`,
      version: 2,
      queued: true,
    });

    // The original delivery row is byte-identical: same frozen payload, same
    // key, same recipient. It remains the evidence of what was first queued.
    const stillOriginal = (await rowFor(orderId, 1))!;
    expect(stillOriginal.payload).toBe(original.payload);
    expect(stillOriginal.payload_hash).toBe(original.payload_hash);
    expect(stillOriginal.idempotency_key).toBe(original.idempotency_key);
    expect(stillOriginal.idempotency_key).toBe(ticketConfirmationIdempotencyKey(orderId));
    expect(stillOriginal.recipient).toBe(original.recipient);
    expect(stillOriginal.updated_at).toBe(original.updated_at);

    // The new row: its own id and key, pending, and a payload that differs
    // from the original in exactly one field.
    const resendRow = (await rowFor(orderId, 2))!;
    expect(resendRow.id).toBe(`eml_${orderId}_ticket_confirmation_v2`);
    expect(resendRow.idempotency_key).toBe(`${ticketConfirmationIdempotencyKey(orderId)}:resend:1`);
    expect(resendRow.state).toBe('pending');
    expect(resendRow.recipient).toBe(newEmail);
    const resent = JSON.parse(resendRow.payload);
    expect(isTicketConfirmationPayload(resent)).toBe(true);
    expect(resent.recipient).toBe(newEmail);
    // Same tickets, same credentials - nothing was reissued or recomputed.
    expect(resent.tickets).toEqual(originalPayload.tickets);
    expect(resent.orderReference).toBe(originalPayload.orderReference);
    expect(resent.event).toEqual(originalPayload.event);
    expect(resent.venue).toEqual(originalPayload.venue);
    expect(resent.template).toBe(originalPayload.template);
    expect(resent.version).toBe(originalPayload.version);

    // The order now carries the corrected address, with a masked audit trail.
    expect(await orderEmail(orderId)).toBe(newEmail);
    const audits = await emailAudits(orderId);
    expect(audits).toHaveLength(1);
    expect(audits[0]!.actor_email).toBe('ops@amped.test');
    expect(audits[0]!.summary).toContain(maskEmail(original.recipient));
    expect(audits[0]!.summary).toContain(maskEmail(newEmail));
    expect(audits[0]!.summary).not.toContain(original.recipient);
    expect(audits[0]!.summary).not.toContain(newEmail);

    // A second correction queues a third row with its own key.
    const second = await resendService().resend(orderId, 'again@example.invalid', 'ops@amped.test');
    expect(second).toEqual({
      deliveryId: `eml_${orderId}_ticket_confirmation_v3`,
      version: 3,
      queued: true,
    });
    const v3 = (await rowFor(orderId, 3))!;
    expect(v3.idempotency_key).toBe(`${ticketConfirmationIdempotencyKey(orderId)}:resend:2`);
    expect((await allRows(orderId))).toHaveLength(3);
  });

  it('is idempotent against double-clicks in flight: both queue, each once, distinctly', async () => {
    const orderId = await queuedOrder(2);
    const service = resendService();
    const [first, second] = await Promise.all([
      service.resend(orderId, 'one@example.invalid', 'ops@amped.test'),
      service.resend(orderId, 'two@example.invalid', 'ops@amped.test'),
    ]);
    expect(new Set([first.version, second.version])).toEqual(new Set([2, 3]));
    const rows = await allRows(orderId);
    expect(rows).toHaveLength(3);
    const keys = rows.map((row) => row.idempotency_key);
    expect(new Set(keys).size).toBe(3);
  });

  it('refuses unpaid, cancelled, refunded and partially refunded orders without touching anything', async () => {
    const unpaid = await (async () => {
      const orders = createD1OrderMutations(db, () => NOW, (prefix) => `${prefix}_rs${++serial}`);
      const created = await orders.createOrder({
        eventId: EVENT,
        items: [{ ticketTypeId: TYPE, quantity: 1 }],
        customerName: 'Never Paid',
        customerEmail: 'never@example.invalid',
        marketingOptIn: false,
      });
      return created.orderId;
    })();
    await expect(resendService().resend(unpaid, 'x@example.invalid', 'ops@amped.test'))
      .rejects.toBeInstanceOf(ConflictError);

    for (const status of ['cancelled', 'expired', 'refunded', 'partially_refunded']) {
      const orderId = await queuedOrder(1);
      await setStatus(orderId, status);
      const emailBefore = await orderEmail(orderId);
      await expect(resendService().resend(orderId, 'x@example.invalid', 'ops@amped.test'))
        .rejects.toBeInstanceOf(ConflictError);
      expect(await orderEmail(orderId)).toBe(emailBefore);
      expect(await allRows(orderId)).toHaveLength(1);
      expect(await emailAudits(orderId)).toHaveLength(0);
    }

    await expect(resendService().resend('ord_missing', 'x@example.invalid', 'ops@amped.test'))
      .rejects.toBeInstanceOf(NotFoundError);
  });

  it('refuses malformed addresses with no side effects', async () => {
    const orderId = await queuedOrder(1);
    const current = await orderEmail(orderId);
    const service = resendService();
    for (const bad of ['', '   ', 'no-at-sign', 'two@@example.com', 'a@b@c.com', 'spaces in@example.com', 'ok@example']) {
      await expect(service.resend(orderId, bad, 'ops@amped.test')).rejects.toBeInstanceOf(ValidationError);
    }
    await expect(service.resend(orderId, 'x'.repeat(320) + '@example.invalid', 'ops@amped.test'))
      .rejects.toBeInstanceOf(ValidationError);
    expect(await orderEmail(orderId)).toBe(current);
    expect(await allRows(orderId)).toHaveLength(1);
  });

  it('creates the first intent when the order was paid before any confirmation existed', async () => {
    const orderId = await paidOrder(2);
    await createD1TicketIssuance(db, () => NOW).issuePaidOrder(orderId);
    expect(await allRows(orderId)).toHaveLength(0);

    const result = await resendService().resend(orderId, 'firsttime@example.invalid', 'ops@amped.test');
    expect(result).toEqual({
      deliveryId: `eml_${orderId}_ticket_confirmation_v1`,
      version: 1,
      queued: true,
    });
    const row = (await rowFor(orderId, 1))!;
    expect(row.recipient).toBe('firsttime@example.invalid');
    expect(row.idempotency_key).toBe(ticketConfirmationIdempotencyKey(orderId));
  });

  it('refuses when tickets are not finished issuing', async () => {
    const orderId = await paidOrder(2); // paid, but never issued
    await expect(resendService().resend(orderId, 'x@example.invalid', 'ops@amped.test'))
      .rejects.toBeInstanceOf(ConflictError);
    expect(await allRows(orderId)).toHaveLength(0);
  });

  it('resends to the address already on the order without correcting it', async () => {
    const orderId = await queuedOrder(1);
    const original = (await rowFor(orderId, 1))!;
    const onFile = original.recipient;

    const result = await resendService().resend(orderId, onFile.toUpperCase(), 'ops@amped.test');
    expect(result).toEqual({ deliveryId: `eml_${orderId}_ticket_confirmation_v2`, version: 2, queued: true });

    const second = (await rowFor(orderId, 2))!;
    expect(second.recipient).toBe(onFile);
    expect(second.state).toBe('pending');
    expect((await rowFor(orderId, 1))!.payload).toBe(original.payload);

    const order = await db.prepare('select customer_email from orders where id = ?1').bind(orderId)
      .first<{ customer_email: string }>();
    expect(order!.customer_email).toBe(onFile);
    expect(await emailAudits(orderId)).toHaveLength(0);
    const resent = await db
      .prepare("select summary from audit_log where entity_id = ?1 and action = 'order.tickets_resent'")
      .bind(orderId)
      .all<{ summary: string }>();
    expect(resent.results).toHaveLength(1);
    expect(resent.results[0]!.summary).not.toContain(onFile);
  });

  it('masks addresses so no full address appears in the audit summary', () => {
    expect(maskEmail('phil@example.com')).toBe('p***@example.com');
    expect(maskEmail('a.b@example.co.uk')).toBe('a***@example.co.uk');
    expect(maskEmail('nonsense')).toBe('***');
  });
});

// == route-level capability checks ==========================================

function routeRequest(body: unknown, locals: unknown) {
  return (POST as (ctx: unknown) => Promise<Response>)({
    params: { orderId: 'ord_test' },
    locals,
    request: new Request('https://amped.test/api/admin/orders/ord_test/resend-tickets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  });
}

const operatorLocals = { operator: { email: 'refunds@amped.test', sub: 'op-1' } };

describe('AMPED-R5 resend route capabilities', () => {
  beforeEach(() => {
    route.resendCall = null;
    route.outcome = null;
    route.failure = null;
    route.operatorAllowed = true;
    route.runForOrderCalls = [];
  });

  it('refuses anonymous and non-operator admins before the service is touched', async () => {
    await expect(routeRequest({ email: 'x@example.invalid' }, {})).resolves.toMatchObject({ status: 403 });
    await expect(
      routeRequest({ email: 'x@example.invalid' }, { operator: { email: 'viewer@amped.test', sub: 'v' } }),
    ).resolves.toMatchObject({ status: 403 });
    route.operatorAllowed = false;
    await expect(routeRequest({ email: 'x@example.invalid' }, operatorLocals)).resolves.toMatchObject({
      status: 403,
    });
    expect(route.resendCall).toBeNull();
  });

  it('rejects a missing email and maps domain errors to safe responses', async () => {
    const missing = await routeRequest({}, operatorLocals);
    expect(missing.status).toBe(400);
    expect(await missing.json()).toEqual({ ok: false, error: 'email-required' });

    route.failure = new ConflictError('Only fully paid orders can have tickets resent.');
    const conflict = await routeRequest({ email: 'x@example.invalid' }, operatorLocals);
    expect(conflict.status).toBe(409);

    route.failure = new ValidationError({ email: 'Enter a valid email address.' });
    const invalid = await routeRequest({ email: 'x@example.invalid' }, operatorLocals);
    expect(invalid.status).toBe(400);

    route.failure = null;
    route.outcome = { deliveryId: 'eml_ord_test_ticket_confirmation_v2', version: 2, queued: true };
    const ok = await routeRequest({ email: 'x@example.invalid' }, operatorLocals);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({
      ok: true,
      deliveryId: 'eml_ord_test_ticket_confirmation_v2',
      version: 2,
      queued: true,
    });
    expect(route.resendCall).toEqual({
      orderId: 'ord_test',
      email: 'x@example.invalid',
      actor: 'refunds@amped.test',
    });
  });
  it('sends a newly queued resend straight away through waitUntil', async () => {
    const pending: Promise<unknown>[] = [];
    const locals = { ...operatorLocals, cfContext: { waitUntil: (p: Promise<unknown>) => pending.push(p) } };
    route.outcome = { deliveryId: 'eml_ord_test_ticket_confirmation_v2', version: 2, queued: true };
    const ok = await routeRequest({ email: 'x@example.invalid' }, locals);
    expect(ok.status).toBe(200);
    expect(pending).toHaveLength(1);
    await pending[0];
    expect(route.runForOrderCalls).toEqual(['ord_test']);

    // Nothing new queued (a repeat of the same address): no extra send.
    pending.length = 0;
    route.runForOrderCalls = [];
    route.outcome = { deliveryId: 'eml_ord_test_ticket_confirmation_v2', version: 2, queued: false };
    await routeRequest({ email: 'x@example.invalid' }, locals);
    expect(pending).toHaveLength(0);
    expect(route.runForOrderCalls).toEqual([]);
  });
});
