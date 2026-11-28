/**
 * AMPED-R5 - the ticket email goes out the moment the payment is booked.
 *
 * The webhook's waitUntil now fires `runForOrder` for the order it just
 * paid and ticketed; the five-minute cron pass stays the backstop. Both
 * paths claim through the same lease fence, so the properties under test are:
 *
 *   - the immediate pass creates the missing intent AND sends, in one call;
 *   - immediate and cron racing the same order produce EXACTLY ONE send;
 *   - no transport means no send, but the intent still lands (cron backstop);
 *   - the webhook fires the pass only on a booked payment, only when a
 *     Cloudflare request context exists, and never lets an email failure
 *     turn into a webhook retry.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { openEphemeralDatabase } from '../../src/db/local.ts';
import { migrate } from '../../src/db/migrations.ts';
import { applySeed } from '../../src/db/seed.ts';
import { createD1OrderMutations } from '../../src/services/orders/service.ts';
import { createMockPaymentProvider } from '../../src/services/payments/mock.ts';
import { createD1TicketIssuance } from '../../src/services/tickets/issuance.ts';
import { createTicketTokenService, newCredentialId } from '../../src/services/tickets/token.ts';
import { createD1EmailDeliveries, type EmailDeliveryService } from '../../src/services/email/deliveries.ts';
import { createEmailDeliveryPass, type EmailDeliveryPass } from '../../src/services/email/runner.ts';
import { createD1TicketResend } from '../../src/services/email/resend-tickets.ts';
import { ticketConfirmationIdempotencyKey } from '../../src/services/email/render.ts';
import { PaymentConfigurationError } from '../../src/services/payments/sumup/types.ts';
import type { EmailTransport, OutboundEmail, TransportResult } from '../../src/services/email/transport.ts';
import type { EmailDeliveryRow } from '../../src/db/schema.ts';

const hook = vi.hoisted(() => ({
  verifyOutcome: null as unknown,
  issued: [] as string[],
  runForOrderCalls: [] as { orderId: string; now: Date }[],
  runForOrderThrows: false,
  passThrows: false,
  waitUntil: [] as Promise<unknown>[],
}));

vi.mock('@/services/index.ts', () => ({
  getSumUpVerification: () => ({
    verifier: { verify: async () => hook.verifyOutcome },
    orders: {
      applyVerifiedPayment: async () => ({ outcome: 'applied', orderId: 'ord_hook_1' }),
      noteVerifiedDecline: async () => {},
    },
    fulfilment: {
      issuePaidOrder: async (orderId: string) => {
        hook.issued.push(orderId);
        return { outcome: 'complete', issued: 1 };
      },
    },
  }),
  getEmailDeliveryPass: () => {
    if (hook.passThrows) throw new PaymentConfigurationError('email is not configured');
    return {
      run: async () => ({}),
      runForOrder: async (orderId: string, now: Date) => {
        hook.runForOrderCalls.push({ orderId, now });
        if (hook.runForOrderThrows) throw new Error('immediate send exploded');
        return { intent: 'created' };
      },
    };
  },
}));

const { POST } = await import('../../src/pages/api/webhooks/sumup.ts');

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const NOW = new Date('2026-11-08T12:00:00.000Z');
const EVENT = 'evt_glass_hearts_nov';
const TYPE = 'tt_gh_ga';

describe('AMPED-R5 immediate email pass (runForOrder)', () => {
  let ephemeral: Awaited<ReturnType<typeof openEphemeralDatabase>>;
  let db: D1Database;
  let serial = 0;
  const tokens = createTicketTokenService(newCredentialId());

  beforeAll(async () => {
    ephemeral = await openEphemeralDatabase();
    db = ephemeral.db;
    await migrate(db);
    await applySeed(db);
  });

  afterAll(async () => ephemeral.dispose());

  function deliveries(): EmailDeliveryService {
    return createD1EmailDeliveries(db);
  }

  async function fulfilledOrder() {
    const orders = createD1OrderMutations(db, () => NOW, (prefix) => `${prefix}_ip${++serial}`);
    const email = `immediate-${++serial}@example.invalid`;
    const created = await orders.createOrder({
      eventId: EVENT,
      items: [{ ticketTypeId: TYPE, quantity: 2 }],
      customerName: 'Immediate Buyer',
      customerEmail: email,
      marketingOptIn: false,
    });
    const provider = createMockPaymentProvider({ now: () => NOW, newId: () => `ip_${++serial}` });
    const checkout = await orders.beginPayment(created.orderId, provider, 'https://amped.test/checkout/return');
    await orders.confirmPayment(created.orderId, checkout.checkoutId, provider);
    await createD1TicketIssuance(db, () => NOW).issuePaidOrder(created.orderId);
    return { orderId: created.orderId, email };
  }

  function recordingTransport(gateMs = 0): { transport: EmailTransport; sent: OutboundEmail[] } {
    const sent: OutboundEmail[] = [];
    const transport: EmailTransport = {
      name: 'fake',
      send: async (email: OutboundEmail): Promise<TransportResult> => {
        if (gateMs > 0) await new Promise((resolve) => setTimeout(resolve, gateMs));
        sent.push(email);
        return { class: 'accepted', providerMessageId: `pm_${sent.length}` };
      },
    };
    return { transport, sent };
  }

  function passWith(transport: EmailTransport | null): EmailDeliveryPass {
    return createEmailDeliveryPass({ deliveries: deliveries(), tokens: () => tokens, transport });
  }

  async function row(orderId: string): Promise<EmailDeliveryRow | null> {
    return db
      .prepare("select * from email_deliveries where order_id = ?1 and message_type = 'ticket-confirmation' and version = 1")
      .bind(orderId)
      .first<EmailDeliveryRow>();
  }

  it('creates the missing intent and sends the email in one immediate pass', async () => {
    const { orderId, email } = await fulfilledOrder();
    const { transport, sent } = recordingTransport();

    const summary = await passWith(transport).runForOrder(orderId, NOW);
    expect(summary).toMatchObject({ intent: 'created', identified: 1, attempted: 1, accepted: 1, transport: 'fake' });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe(email);
    expect(sent[0]!.idempotencyKey).toBe(ticketConfirmationIdempotencyKey(orderId));
    const rowAfter = (await row(orderId))!;
    expect(rowAfter.state).toBe('accepted');
    expect(rowAfter.attempt_count).toBe(1);

    // A second immediate pass finds nothing due: exactly one send, still.
    const again = await passWith(transport).runForOrder(orderId, NOW);
    expect(again).toMatchObject({ intent: 'exists', identified: 0, attempted: 0 });
    expect(sent).toHaveLength(1);
  });

  it('reports not_eligible and sends nothing for an order that is not ticketed', async () => {
    const orders = createD1OrderMutations(db, () => NOW, (prefix) => `${prefix}_ip${++serial}`);
    const created = await orders.createOrder({
      eventId: EVENT,
      items: [{ ticketTypeId: TYPE, quantity: 1 }],
      customerName: 'Not Paid',
      customerEmail: 'notpaid@example.invalid',
      marketingOptIn: false,
    });
    const { transport, sent } = recordingTransport();
    const summary = await passWith(transport).runForOrder(created.orderId, NOW);
    expect(summary).toMatchObject({ intent: 'not_eligible', identified: 0, attempted: 0, transport: 'fake' });
    expect(sent).toHaveLength(0);
  });

  it('sends exactly once when the immediate pass and the cron pass race', async () => {
    for (let round = 0; round < 5; round += 1) {
      const { orderId } = await fulfilledOrder();
      const { transport, sent } = recordingTransport(10); // overlap the sends
      const immediate = passWith(transport).runForOrder(orderId, NOW);
      const cron = passWith(transport).run(NOW);
      const [first, second] = await Promise.all([immediate, cron]);
      const accepted = first.accepted + second.accepted;
      const attempted = first.attempted + second.attempted;
      expect(accepted).toBe(1);
      expect(attempted).toBe(1);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.idempotencyKey).toBe(ticketConfirmationIdempotencyKey(orderId));
      const rowAfter = (await row(orderId))!;
      expect(rowAfter.state).toBe('accepted');
      expect(rowAfter.attempt_count).toBe(1);
    }
  });

  it('still creates the intent without a transport, and the cron backstop sends later', async () => {
    const { orderId } = await fulfilledOrder();
    const summary = await passWith(null).runForOrder(orderId, NOW);
    expect(summary).toMatchObject({ intent: 'created', identified: 0, attempted: 0, transport: null });
    expect((await row(orderId))!.state).toBe('pending');

    const { transport, sent } = recordingTransport();
    const later = await passWith(transport).run(NOW);
    expect(later.accepted).toBe(1);
    expect(sent).toHaveLength(1);
  });

  it('sends a queued resend immediately, with the resend key', async () => {
    const { orderId } = await fulfilledOrder();
    const first = recordingTransport();
    await passWith(first.transport).runForOrder(orderId, NOW); // base email out
    expect(first.sent).toHaveLength(1);

    await createD1TicketResend(db, () => NOW).resend(orderId, 'fixed@example.invalid', 'ops@amped.test');
    const second = recordingTransport();
    const summary = await passWith(second.transport).runForOrder(orderId, NOW);
    expect(summary).toMatchObject({ identified: 1, attempted: 1, accepted: 1 });
    expect(second.sent).toHaveLength(1);
    expect(second.sent[0]!.to).toBe('fixed@example.invalid');
    expect(second.sent[0]!.idempotencyKey).toBe(`${ticketConfirmationIdempotencyKey(orderId)}:resend:1`);
  });
});

// == webhook wiring ==========================================================

function webhookRequest() {
  return new Request('https://amped.test/api/webhooks/sumup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ event_type: 'CHECKOUT_STATUS_CHANGED', id: 'chk_hook_1' }),
  });
}

async function callWebhook(locals: unknown) {
  return (POST as (ctx: unknown) => Promise<Response>)({ request: webhookRequest(), locals });
}

describe('AMPED-R5 webhook fires the immediate pass', () => {
  beforeEach(() => {
    hook.verifyOutcome = null;
    hook.issued.length = 0;
    hook.runForOrderCalls.length = 0;
    hook.runForOrderThrows = false;
    hook.passThrows = false;
    hook.waitUntil.length = 0;
  });

  function contextlocals() {
    return {
      cfContext: {
        waitUntil: (promise: Promise<unknown>) => {
          hook.waitUntil.push(promise);
        },
      },
    };
  }

  it('queues exactly one waitUntil pass after a booked payment', async () => {
    hook.verifyOutcome = { kind: 'paid', verified: { checkoutId: 'chk_hook_1' } };
    const response = await callWebhook(contextlocals());
    expect(response.status).toBe(204);
    expect(hook.issued).toEqual(['ord_hook_1']);
    expect(hook.waitUntil).toHaveLength(1);
    await expect(hook.waitUntil[0]).resolves.toBeDefined();
    expect(hook.runForOrderCalls).toHaveLength(1);
    expect(hook.runForOrderCalls[0]!.orderId).toBe('ord_hook_1');
  });

  it('never fires for a payment that was not booked', async () => {
    hook.verifyOutcome = { kind: 'not-paid', status: 'FAILED', orderReference: 'AMP-X', decline: null };
    const response = await callWebhook(contextlocals());
    expect(response.status).toBe(204);
    expect(hook.issued).toHaveLength(0);
    expect(hook.waitUntil).toHaveLength(0);
    expect(hook.runForOrderCalls).toHaveLength(0);
  });

  it('skips quietly without a Cloudflare request context', async () => {
    hook.verifyOutcome = { kind: 'paid', verified: { checkoutId: 'chk_hook_1' } };
    const response = await callWebhook({});
    expect(response.status).toBe(204);
    expect(hook.issued).toEqual(['ord_hook_1']);
    expect(hook.runForOrderCalls).toHaveLength(0); // nothing unowned behind us
  });

  it('an exploding pass can never turn the webhook into a retry', async () => {
    hook.verifyOutcome = { kind: 'paid', verified: { checkoutId: 'chk_hook_1' } };
    hook.runForOrderThrows = true;
    const response = await callWebhook(contextlocals());
    expect(response.status).toBe(204); // not 502: money is booked
    expect(hook.waitUntil).toHaveLength(1);
    await expect(hook.waitUntil[0]).resolves.toBeUndefined();
  });

  it('an unconfigured email runtime still books the payment', async () => {
    hook.verifyOutcome = { kind: 'paid', verified: { checkoutId: 'chk_hook_1' } };
    hook.passThrows = true;
    const response = await callWebhook(contextlocals());
    expect(response.status).toBe(204);
    expect(hook.issued).toEqual(['ord_hook_1']);
    expect(hook.waitUntil).toHaveLength(0);
  });
});
