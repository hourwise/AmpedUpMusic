/**
 * Order state machine (AMPED-06A).
 *
 * The graph is exactly the one documented on `OrderStatus` in domain.ts:
 *
 *   pending --reserve--> awaiting_payment --verified--> paid --> refunded
 *      |                        |
 *      +--abandoned--> cancelled +--expired/failed--> expired
 *
 * Scope boundaries this module does NOT cross:
 *  - `paid` is reachable only through `confirmPayment`, which asks a
 *    `PaymentProvider` for the authoritative result. There is no `setStatus`,
 *    no `markPaid`, and no accepted status string on any public method.
 *  - There is no reservation sweep, no lazy reconciliation, no maxPerOrder
 *    holding rule and no oversell protection: those are AMPED-06B/06C. The
 *    checkout window is written only because the accepted schema requires
 *    `reservation_expires_at` on an `awaiting_payment` row.
 *
 * AMPED-07B narrowed exactly two things here and nothing else:
 *  - `reservation_expires_at` is now the provider's own `checkout.expiresAt`,
 *    stored verbatim. There is no locally calculated 30-minute window any
 *    more, because two independent clocks meant the local hold could outlive
 *    the hosted payment session and keep stock off sale for a dead checkout.
 *  - `beginPayment` takes an absolute `returnUrl` derived server-side from the
 *    current request, because a real provider cannot be handed a relative path
 *    and the browser must not choose where a payment session returns to.
 *  - No tickets are issued; issuance is AMPED-08A.
 *  - Refund transitions (`refunded`, `partially_refunded`) are not implemented:
 *    domain.ts documents `paid --> refunded` without defining partial-refund
 *    edges, and refunds are reconciled in a later phase. No edge into
 *    `partially_refunded` is invented here.
 *
 * Orders and order items are written from server-authoritative ticket data
 * (integer pence). References are `AMP-YY-NNNNN` with a bounded retry on the
 * database's unique-reference failure - never a read-then-increment.
 */

import { ConflictError, NotFoundError, ValidationError } from '@/lib/validation.ts';
import type { OrderStatus } from '@/types/domain.ts';

import type { PaymentProvider } from '../contracts.ts';
import { createD1TicketInventoryService } from '../d1/tickets.ts';
import {
  createD1InventoryReservations,
  inventoryConflict,
  type AcquireReservationResult,
} from '../inventory/acquire.ts';

export interface CheckoutItemInput {
  ticketTypeId: string;
  quantity: number;
}

export interface CheckoutInput {
  eventId: string;
  items: ReadonlyArray<CheckoutItemInput>;
  customerName: string;
  customerEmail: string;
  customerPhone?: string;
  marketingOptIn?: boolean;
}

export interface CreatedOrder {
  orderId: string;
  reference: string;
  totalInPence: number;
  status: OrderStatus;
}

export interface BegunPayment {
  orderId: string;
  reference: string;
  checkoutId: string;
  redirectUrl: string;
  expiresAt: string;
}

export type CheckoutStatus = {
  state: 'pending' | 'declined' | 'confirmed' | 'failed' | 'review' | 'refunded';
  reference: string;
  resumeUrl?: string;
};

export type HostedCheckoutStart =
  | { state: 'ready'; created: boolean; checkout: BegunPayment; totalInPence: number }
  | CheckoutStatus;

interface CheckoutAttempt {
  keyHash: string;
  requestHash: string;
}

interface CheckoutAttemptRow {
  id: string;
  reference: string;
  status: OrderStatus;
  total_in_pence: number;
  reservation_expires_at: string | null;
  payment_reference: string | null;
  hosted_checkout_url: string | null;
  checkout_request_hash: string;
  event_status: string;
  ticketing_mode: string;
  payment_attempt_declined: number;
}

export class CheckoutAttemptConflict extends Error {}

export function validCheckoutAttemptKey(key: string | null): key is string {
  return key !== null && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(key);
}

async function checkoutDigest(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export interface ConfirmedPayment {
  orderId: string;
  status: OrderStatus;
  paidAt?: string;
}

/**
 * A payment the server has ALREADY verified against the provider (AMPED-07C1).
 *
 * Constructing one of these is a claim that every correlation check has
 * passed: the provider was asked over an authenticated channel, it said PAID,
 * and the checkout it described matches this local order's reference, total,
 * currency and merchant. Nothing in this type comes from a webhook payload
 * except indirectly - the payload supplies only the checkout id that triggered
 * the lookup, and carries no payment authority of its own.
 *
 * It deliberately holds no provider response, no customer data and no
 * credentials: it is the small, already-trusted residue of verification.
 */
export interface VerifiedPayment {
  /** The local order, established by correlation - never by the payload. */
  orderId: string;
  /** The provider checkout id, already matched against payment_reference. */
  checkoutId: string;
  /** Which provider observed the payment. Scopes the observation record. */
  provider: string;
  /**
   * The provider's successful TRANSACTION id - not the checkout id.
   *
   * This is the observation identity. One checkout can be attempted many
   * times and can move FAILED -> PAID, so deduplicating on a checkout id
   * would let an early failure permanently suppress the later real payment.
   */
  transactionId: string;
  /** Authoritative paid timestamp, from the provider's successful transaction. */
  paidAt: string;
}

/**
 * What `applyVerifiedPayment` did. Business outcomes are returned, not thrown:
 * a webhook handler has to tell "we paid it" from "it was already paid" from
 * "the hold had gone" without catching exceptions to do routing.
 */
export type ApplyPaymentResult =
  | { outcome: 'applied'; orderId: string; paidAt: string }
  | { outcome: 'already-paid'; orderId: string; paidAt?: string }
  | { outcome: 'not-applicable'; orderId: string; status: OrderStatus };

/** One order the reconciler may still be able to rescue. */
export interface ReconciliationCandidate {
  orderId: string;
  reference: string;
  /** Always non-null: an order without one has no provider checkout to ask about. */
  paymentReference: string;
  reservationExpiresAt: string;
}

/**
 * One `pending` order whose checkout start may have created a provider
 * session we never learned about (AMPED-R5 start recovery).
 */
export interface PendingStartCandidate {
  orderId: string;
  reference: string;
  totalInPence: number;
  createdAt: string;
}

/** A provider checkout the start-recovery pass found for a pending order. */
export interface RecoveredCheckoutAttach {
  orderId: string;
  provider: string;
  checkoutId: string;
  /** The provider's own `valid_until`, stored verbatim as the hold boundary. */
  expiresAt: string;
  hostedUrl?: string;
}

/** The minimum local truth needed to correlate a provider checkout. */
export interface PaymentCorrelationSnapshot {
  orderId: string;
  reference: string;
  status: OrderStatus;
  totalInPence: number;
  paymentReference: string;
}

export interface OrderMutationService {
  createOrder(input: CheckoutInput): Promise<CreatedOrder>;
  startHostedCheckout(input: CheckoutInput, provider: PaymentProvider, returnUrl: string, key: string): Promise<HostedCheckoutStart>;
  getCheckoutStatus(key: string, allowResume?: boolean): Promise<CheckoutStatus | null>;
  noteVerifiedDecline(orderId: string, checkoutId: string): Promise<void>;
  /**
   * Create the provider checkout and activate the local reservation.
   *
   * `returnUrl` MUST be an absolute URL derived server-side from the current
   * request (AMPED-07B). It is a parameter rather than a constant because the
   * provider needs an origin, and because the browser must never be able to
   * choose where a payment session returns to.
   */
  beginPayment(
    orderId: string,
    provider: PaymentProvider,
    returnUrl: string,
  ): Promise<BegunPayment>;
  /**
   * Provider-authoritative confirmation for the mock-era checkout route.
   *
   * Retrieves the provider state itself and then delegates the actual
   * transition to `applyVerifiedPayment`. It is NOT a second writer to `paid`.
   */
  confirmPayment(
    orderId: string,
    checkoutId: string,
    provider: PaymentProvider,
  ): Promise<ConfirmedPayment>;
  /**
   * THE single local primitive that moves an order to `paid` (AMPED-07C1).
   *
   * Performs no network I/O whatsoever - verification happened before it was
   * called. AMPED-07C's webhook and AMPED-07D's scheduled reconciliation both
   * call exactly this, so there is one writer to `paid` and one place where
   * the atomicity, the audit and the observation record are decided.
   */
  applyVerifiedPayment(verified: VerifiedPayment): Promise<ApplyPaymentResult>;
  /**
   * Resolve a provider checkout id to the local order holding it.
   *
   * Backed by the 0012 partial unique index, so it cannot return two orders
   * for one checkout id - which would mean crediting someone else's payment.
   */
  findOrderByPaymentReference(
    provider: string,
    paymentReference: string,
  ): Promise<PaymentCorrelationSnapshot | null>;
  /**
   * Orders a scheduled reconciliation could still rescue (AMPED-07D).
   *
   * Deliberately narrow: an order only qualifies while a verified payment
   * could actually be applied to it. That means a LIVE hold, because
   * `applyVerifiedPayment` refuses an expired one and resurrecting released
   * stock is never correct. Asking SumUp about orders we could not act on
   * anyway would just spend requests to learn nothing.
   *
   * Bounded by `limit` and ordered by the soonest expiry, so the orders
   * closest to losing their hold are rescued first.
   */
  listReconciliationCandidates(
    provider: string,
    now: Date,
    limit: number,
  ): Promise<ReconciliationCandidate[]>;
  cancelOrder(orderId: string): Promise<void>;
  expireOrder(orderId: string): Promise<void>;
  /**
   * Orders whose hosted checkout start never finished (AMPED-R5).
   *
   * `startHostedCheckout` leaves an order `pending` with no
   * `payment_reference` when the create call fails in a way that is NOT
   * definitive - the checkout may or may not exist at SumUp. Only a
   * read-only lookup by our own order reference can tell.
   *
   * Deliberately bounded and oldest-first, and only after a grace period:
   * an order created seconds ago may simply still be mid-request, and
   * asking SumUp about it every tick would spend API calls on traffic that
   * needs no recovery at all.
   */
  listPendingStartCandidates(olderThan: Date, limit: number): Promise<PendingStartCandidate[]>;
  /**
   * Attach a provider checkout discovered after the fact, through the SAME
   * atomic capacity gate `beginPayment` uses (AMPED-R5).
   *
   * Returns rather than throws when the basket no longer fits, so the
   * recovery pass can leave the order to the existing discrepancy and
   * expiry handling instead of forcing an oversell or exposing a URL.
   */
  attachRecoveredCheckout(input: RecoveredCheckoutAttach): Promise<AcquireReservationResult>;
  /**
   * Reservation-expiry sweep (AMPED-06B): persist `expired` for holds whose
   * 30-minute window has passed. Idempotent - a second run transitions and
   * audits nothing further.
   */
  expireDueReservations(now: Date): Promise<{ expired: number }>;
}

type IdFactory = (prefix: string) => string;
const defaultId: IdFactory = (prefix) => `${prefix}_${crypto.randomUUID()}`;

/** Only a published gig sells tickets; everything else is not on sale. */
const SELLABLE_EVENT_STATUS_SQL = "status = 'published' and ticketing_mode = 'internal'";
const MAX_REFERENCE_ATTEMPTS = 8;
const MAX_LINE_QUANTITY = 99;

const AUDIT_SQL =
  'insert into audit_log (id, actor_email, action, entity_type, entity_id, summary, occurred_at) ' +
  'values (?1, ?2, ?3, ?4, ?5, ?6, ?7)';

interface TicketTypeRow {
  id: string;
  event_id: string;
  name: string;
  price_in_pence: number;
  visibility: string;
  max_per_order: number | null;
  sales_open_at: string | null;
  sales_close_at: string | null;
}

interface OrderRow {
  id: string;
  reference: string;
  event_id: string;
  status: OrderStatus;
  total_in_pence: number;
  customer_email: string;
  reservation_expires_at: string | null;
}

class D1OrderMutations implements OrderMutationService {
  private lastStamp = 0;

  constructor(
    private readonly db: D1Database,
    private readonly now: () => Date = () => new Date(),
    private readonly newId: IdFactory = defaultId,
    /** Test seam: force reference candidates (collision/retry behaviour). */
    private readonly referenceSource?: () => string,
  ) {}

  createOrder(input: CheckoutInput): Promise<CreatedOrder> {
    return this.insertOrder(input);
  }

  async startHostedCheckout(
    input: CheckoutInput,
    provider: PaymentProvider,
    returnUrl: string,
    key: string,
  ): Promise<HostedCheckoutStart> {
    const items = this.normaliseItems(input.items);
    items.sort((left, right) => left.ticketTypeId.localeCompare(right.ticketTypeId));
    const requestHash = await checkoutDigest(JSON.stringify([
      input.eventId, items, input.customerName, input.customerEmail,
      input.customerPhone ?? null, Boolean(input.marketingOptIn),
    ]));
    const keyHash = await checkoutDigest(key);
    const existing = await this.findCheckoutAttempt(keyHash);
    if (existing) return this.resumeHostedCheckout(existing, requestHash);

    let order: CreatedOrder;
    try {
      // Only the writer that durably inserts this key can send a create POST.
      // After a crash or timeout we keep the claim and never guess that the
      // provider did nothing. An operator can correlate by the order reference.
      order = await this.insertOrder({ ...input, items }, { keyHash, requestHash });
    } catch (error) {
      const claimed = await this.findCheckoutAttempt(keyHash);
      if (claimed) return this.resumeHostedCheckout(claimed, requestHash);
      throw error;
    }

    try {
      const checkout = await this.beginPayment(order.orderId, provider, returnUrl, true);
      return { state: 'ready', created: true, checkout, totalInPence: order.totalInPence };
    } catch (error) {
      if (error instanceof ConflictError || error instanceof NotFoundError || error instanceof ValidationError) {
        // A failed sale gate never exposes the hosted URL.
        await this.cancelOrder(order.orderId);
        throw error;
      }
      if (provider.isDefinitiveCheckoutFailure?.(error)) {
        await this.cancelOrder(order.orderId);
        return { state: 'failed', reference: order.reference };
      }
      return { state: 'pending', reference: order.reference };
    }
  }

  async getCheckoutStatus(key: string, allowResume = false): Promise<CheckoutStatus | null> {
    const attempt = await this.findCheckoutAttempt(await checkoutDigest(key));
    if (!attempt) return null;
    const status = this.checkoutStatus(attempt);
    const checkout = allowResume ? this.reusableCheckout(attempt, status) : null;
    return checkout ? { ...status, resumeUrl: checkout.redirectUrl } : status;
  }

  async noteVerifiedDecline(orderId: string, checkoutId: string): Promise<void> {
    await this.db.prepare(
      "update orders set payment_attempt_declined = 1 where id = ?1 and payment_reference = ?2 " +
      "and checkout_attempt_hash is not null and status = 'awaiting_payment' and payment_attempt_declined = 0",
    ).bind(orderId, checkoutId).run();
  }

  private async findCheckoutAttempt(keyHash: string): Promise<CheckoutAttemptRow | null> {
    return this.db.prepare(
      'select o.id, o.reference, o.status, o.total_in_pence, o.reservation_expires_at, ' +
      'o.payment_reference, o.hosted_checkout_url, o.checkout_request_hash, o.payment_attempt_declined, e.status as event_status, e.ticketing_mode ' +
      'from orders o join events e on e.id = o.event_id where o.checkout_attempt_hash = ?1',
    ).bind(keyHash).first<CheckoutAttemptRow>();
  }

  private checkoutStatus(order: CheckoutAttemptRow): CheckoutStatus {
    let state: CheckoutStatus['state'] = 'pending';
    if (order.status === 'paid') state = 'confirmed';
    else if (order.status === 'cancelled') state = 'failed';
    else if (order.status === 'refunded') state = 'refunded';
    else if (order.status === 'partially_refunded' || order.status === 'expired' ||
             (order.reservation_expires_at && Date.parse(order.reservation_expires_at) <= this.now().getTime())) {
      state = 'review';
    } else if (order.payment_attempt_declined === 1) state = 'declined';
    return { state, reference: order.reference };
  }

  private resumeHostedCheckout(order: CheckoutAttemptRow, requestHash: string): HostedCheckoutStart {
    if (order.checkout_request_hash !== requestHash) throw new CheckoutAttemptConflict();
    const status = this.checkoutStatus(order);
    const checkout = this.reusableCheckout(order, status);
    return checkout
      ? { state: 'ready', created: false, totalInPence: order.total_in_pence, checkout }
      : status;
  }

  private reusableCheckout(order: CheckoutAttemptRow, status: CheckoutStatus): BegunPayment | null {
    if (status.state !== 'pending' || order.status !== 'awaiting_payment' ||
        order.event_status !== 'published' || order.ticketing_mode !== 'internal' || !order.hosted_checkout_url ||
        !order.payment_reference || !order.reservation_expires_at) return null;
    return {
      orderId: order.id,
      reference: order.reference,
      checkoutId: order.payment_reference,
      redirectUrl: order.hosted_checkout_url,
      expiresAt: order.reservation_expires_at,
    };
  }

  private async insertOrder(input: CheckoutInput, checkoutAttempt?: CheckoutAttempt): Promise<CreatedOrder> {
    const items = this.normaliseItems(input.items);
    const event = await this.db
      .prepare(`select status from events where id = ?1 and ${SELLABLE_EVENT_STATUS_SQL}`)
      .bind(input.eventId)
      .first<{ status: string }>();
    if (!event) throw new NotFoundError('That gig is not taking orders.');

    // Authoritative ticket definitions: price and name are captured here.
    const captured: Array<{ ticketTypeId: string; quantity: number; name: string; price: number }> = [];
    for (const item of items) {
      const row = await this.db
        .prepare(
          'select id, event_id, name, price_in_pence, visibility, max_per_order, sales_open_at, sales_close_at from ticket_types where id = ?1',
        )
        .bind(item.ticketTypeId)
        .first<TicketTypeRow>();
      if (!row || row.event_id !== input.eventId || row.visibility !== 'public') {
        throw new NotFoundError('That ticket type is not on sale for this gig.');
      }
      // maxPerOrder is authoritative server-side and never clamped silently.
      if (row.max_per_order !== null && item.quantity > row.max_per_order) {
        throw new ValidationError({
          items: `You can order at most ${row.max_per_order} of ${row.name} at a time.`,
        });
      }
      captured.push({
        ticketTypeId: row.id,
        quantity: item.quantity,
        name: row.name,
        price: row.price_in_pence,
      });
    }

    const total = captured.reduce((sum, entry) => sum + entry.price * entry.quantity, 0);
    const at = this.stamp();

    for (let attempt = 0; attempt < MAX_REFERENCE_ATTEMPTS; attempt += 1) {
      const orderId = this.newId('ord');
      const reference = this.reference();
      const statements: D1PreparedStatement[] = [
        this.db
          .prepare(
            'insert into orders (id, reference, event_id, customer_name, customer_email, customer_phone, status, total_in_pence, fee_in_pence, marketing_opt_in, created_at, updated_at, checkout_attempt_hash, checkout_request_hash) ' +
              "values (?1, ?2, ?3, ?4, ?5, ?6, 'pending', ?7, 0, ?8, ?9, ?9, ?10, ?11)",
          )
          .bind(
            orderId,
            reference,
            input.eventId,
            input.customerName,
            input.customerEmail,
            input.customerPhone ?? null,
            total,
            input.marketingOptIn ? 1 : 0,
            at,
            checkoutAttempt?.keyHash ?? null,
            checkoutAttempt?.requestHash ?? null,
          ),
      ];
      for (const entry of captured) {
        statements.push(
          this.db
            .prepare(
              'insert into order_items (id, order_id, ticket_type_id, quantity, unit_price_in_pence, ticket_type_name) values (?1, ?2, ?3, ?4, ?5, ?6)',
            )
            .bind(this.newId('oi'), orderId, entry.ticketTypeId, entry.quantity, entry.price, entry.name),
        );
      }
      statements.push(
        this.audit('order.created', orderId, `Created ${reference}`, at),
      );

      try {
        await this.db.batch(statements);
        return { orderId, reference, totalInPence: total, status: 'pending' };
      } catch (error) {
        if (!isReferenceCollision(error) || attempt === MAX_REFERENCE_ATTEMPTS - 1) {
          // Only the specific unique-reference failure is retried; anything
          // else (including exhausted retries) surfaces as a controlled error.
          if (isReferenceCollision(error)) {
            throw new ConflictError('Could not allocate an order reference. Please try again.');
          }
          throw error;
        }
      }
    }
    throw new ConflictError('Could not allocate an order reference. Please try again.');
  }

  async beginPayment(
    orderId: string,
    provider: PaymentProvider,
    returnUrl: string,
    persistHostedUrl = false,
  ): Promise<BegunPayment> {
    assertAbsoluteReturnUrl(returnUrl);

    const order = await this.loadOrder(orderId);
    if (order.status === 'awaiting_payment') {
      throw new ConflictError('Payment for this order has already started.');
    }
    if (order.status !== 'pending') {
      throw new ValidationError({ status: `An order in ${order.status} cannot start payment.` });
    }

    // Everything is validated before any reservation is activated, so a bad
    // line can never leave an orphan awaiting_payment hold.
    await this.assertReservable(order);

    const checkout = await provider.createCheckout({
      orderId: order.id,
      reference: order.reference,
      amountInPence: order.total_in_pence,
      currency: 'GBP',
      customerEmail: order.customer_email,
      returnUrl,
    });

    if (persistHostedUrl && new URL(checkout.redirectUrl).protocol !== 'https:') {
      throw new Error('The payment provider returned an unusable hosted checkout URL.');
    }

    // ONE canonical logical now for the capacity cutoff and the row's
    // updated_at - the trigger reads the same instant via NEW.updated_at.
    const now = this.now();
    const at = now.toISOString();

    // ONE expiry clock (AMPED-07B). The reservation expires exactly when the
    // provider's checkout expires - the value is stored verbatim, never
    // recomputed locally, so there is no second 30-minute boundary that could
    // hold stock after the customer's payment session has already died.
    const reservationExpiresAt = checkout.expiresAt;
    assertUsableProviderExpiry(reservationExpiresAt, now);

    // PRIMARY stock authority (AMPED-06C): one conditional mutation that
    // checks the whole basket atomically. The advisory read above is not the
    // gate; the 0011 trigger remains the second line of defence.
    const acquired = await createD1InventoryReservations(this.db).acquireReservation({
      orderId,
      now,
      expiresAt: reservationExpiresAt,
      provider: provider.name,
      reference: checkout.checkoutId,
      hostedUrl: persistHostedUrl ? checkout.redirectUrl : undefined,
    });
    if (!acquired.acquired) throw inventoryConflict(acquired.reason);

    // Audited only after the transition succeeded, guarded on the exact row
    // state this acquisition wrote.
    await this.db
      .prepare(
        'insert into audit_log (id, actor_email, action, entity_type, entity_id, summary, occurred_at) ' +
          'select ?1, ?2, ?3, ?4, ?5, ?6, ?7 where exists (select 1 from orders where id = ?5 and status = ?8 and updated_at = ?9)',
      )
      .bind(
        this.newId('aud'),
        'checkout',
        'order.awaiting_payment',
        'order',
        orderId,
        `Started payment for ${order.reference}`,
        at,
        'awaiting_payment',
        at,
      )
      .run();

    return {
      orderId,
      reference: order.reference,
      checkoutId: checkout.checkoutId,
      redirectUrl: checkout.redirectUrl,
      expiresAt: checkout.expiresAt,
    };
  }

  async confirmPayment(
    orderId: string,
    checkoutId: string,
    provider: PaymentProvider,
  ): Promise<ConfirmedPayment> {
    const order = await this.loadOrder(orderId);

    // Idempotent: a second confirmation of an already-paid order changes
    // nothing and reports the same paid state.
    if (order.status === 'paid') return { orderId, status: 'paid' };
    if (order.status !== 'awaiting_payment') {
      throw new ValidationError({
        status: `An order in ${order.status} cannot be confirmed as paid.`,
      });
    }

    // An expired local hold is never resurrected by a late confirmation. The
    // inventory read already released the stock; the operator/provider
    // reconciliation for real SumUp discrepancies belongs to a later phase.
    const nowMs = this.now().getTime();
    if (
      order.reservation_expires_at !== null &&
      Date.parse(order.reservation_expires_at) <= nowMs
    ) {
      throw new ConflictError('This reservation has expired. Start checkout again.');
    }

    const result = await provider.confirm(checkoutId);

    // AMPED-07C1: a provider FAILURE no longer expires the order.
    //
    // It used to map `failed` -> local `expired`, which released the stock
    // immediately. That is wrong against a hosted checkout: a declined card
    // can be retried on the provider's own page, so a FAILED observation
    // means "this attempt did not work", not "this customer has gone". Acting
    // on it would sell the tickets out from under someone who is still paying
    // and may yet succeed. Expiry belongs solely to the time-based
    // reservation sweep (AMPED-06B), which is the one thing that actually
    // knows the customer has run out of time.
    if (result.status !== 'paid') {
      return { orderId, status: order.status };
    }

    // The generic PaymentProvider contract exposes no transaction identity,
    // so the checkout id stands in as the observation key for this path. The
    // SumUp webhook path has a real transaction id and uses it.
    const applied = await this.applyVerifiedPayment({
      orderId,
      checkoutId,
      provider: provider.name,
      transactionId: checkoutId,
      paidAt: result.paidAt ?? this.now().toISOString(),
    });

    if (applied.outcome === 'not-applicable') {
      throw new ConflictError('This order changed while payment was confirming.');
    }
    return applied.paidAt
      ? { orderId, status: 'paid', paidAt: applied.paidAt }
      : { orderId, status: 'paid' };
  }

  async applyVerifiedPayment(verified: VerifiedPayment): Promise<ApplyPaymentResult> {
    const order = await this.loadOrder(verified.orderId);

    if (order.status === 'paid') {
      const paidAt = await this.paidAtFor(verified.orderId);
      return paidAt
        ? { outcome: 'already-paid', orderId: verified.orderId, paidAt }
        : { outcome: 'already-paid', orderId: verified.orderId };
    }
    if (order.status !== 'awaiting_payment') {
      return { outcome: 'not-applicable', orderId: verified.orderId, status: order.status };
    }

    // SumUp can report fractional seconds beyond millisecond precision. D1's
    // timestamp CHECK requires the canonical millisecond ISO form. Preserve
    // the provider's instant while normalising it before the atomic write.
    // An invalid provider timestamp throws before any payment state changes.
    const paidAt = new Date(verified.paidAt).toISOString();
    const at = this.stamp();
    const reservationFloor = this.now().toISOString();
    const observationKey = `${verified.provider}_txn:${verified.transactionId}`;

    // ONE batch, three statements, every one of them conditional.
    //
    //  1. The transition. The predicate IS the correctness gate: only an
    //     unexpired awaiting_payment row can become paid, so of N concurrent
    //     deliveries exactly one sees changes === 1 and the sweep can never
    //     be undone by a late payment.
    //
    //  2. The audit. Previously this was an UNCONDITIONAL insert beside a
    //     conditional update, so concurrent duplicates produced one
    //     transition and several `order.paid` rows. It is now guarded on the
    //     absence of such a row. The guard is on existence rather than on the
    //     values this batch wrote, because `paid_at` comes from the provider
    //     and is IDENTICAL across duplicate deliveries - a value-based guard
    //     would match for every loser too.
    //
    //  3. The observation. Keyed on the provider's transaction id, so a
    //     retry of the same payment is ignored while a genuinely later
    //     payment on the same checkout still records. ON CONFLICT DO NOTHING
    //     keeps a duplicate delivery harmless instead of raising.
    //
    // D1 serialises write transactions, so the losers' guards observe the
    // winner's committed rows rather than racing them.
    const results = await this.db.batch([
      this.db
        .prepare(
          "update orders set status = 'paid', paid_at = ?1, updated_at = ?2 " +
            "where id = ?3 and status = 'awaiting_payment' and reservation_expires_at > ?4",
        )
        .bind(paidAt, at, verified.orderId, reservationFloor),
      this.db
        .prepare(
          'insert into audit_log (id, actor_email, action, entity_type, entity_id, summary, occurred_at) ' +
            "select ?1, ?2, 'order.paid', 'order', ?3, ?4, ?5 " +
            'where exists (select 1 from orders where id = ?3 and status = ?6 and updated_at = ?5) ' +
            "and not exists (select 1 from audit_log where entity_type = 'order' and entity_id = ?3 and action = 'order.paid')",
        )
        .bind(
          this.newId('aud'),
          `system:${verified.provider}-payment`,
          verified.orderId,
          `Paid ${order.reference}`,
          at,
          'paid',
        ),
      this.db
        .prepare(
          'insert into processed_webhooks (id, provider, provider_event_id, received_at, processed_at) ' +
            'values (?1, ?2, ?3, ?4, ?4) on conflict (provider, provider_event_id) do nothing',
        )
        .bind(this.newId('pwh'), verified.provider, observationKey, at),
    ]);

    if (((results[0]?.meta?.changes ?? 0) as number) === 0) {
      const current = await this.loadOrder(verified.orderId);
      if (current.status === 'paid') {
        const paidAt = await this.paidAtFor(verified.orderId);
        return paidAt
          ? { outcome: 'already-paid', orderId: verified.orderId, paidAt }
          : { outcome: 'already-paid', orderId: verified.orderId };
      }
      // The hold lapsed between the read and the write: the sweep won. This
      // is a real money discrepancy for AMPED-07D to surface, not something
      // to resolve here by resurrecting released stock.
      return { outcome: 'not-applicable', orderId: verified.orderId, status: current.status };
    }

    return { outcome: 'applied', orderId: verified.orderId, paidAt };
  }

  async findOrderByPaymentReference(
    provider: string,
    paymentReference: string,
  ): Promise<PaymentCorrelationSnapshot | null> {
    // The 0012 partial unique index makes this at most one row and keeps the
    // scan off a public, unauthenticated endpoint. Provider is matched too, so
    // a mock reference can never answer for a SumUp checkout.
    const row = await this.db
      .prepare(
        'select id, reference, status, total_in_pence, payment_reference from orders ' +
          'where payment_reference = ?1 and payment_provider = ?2',
      )
      .bind(paymentReference, provider)
      .first<{
        id: string;
        reference: string;
        status: OrderStatus;
        total_in_pence: number;
        payment_reference: string;
      }>();
    if (!row) return null;
    return {
      orderId: row.id,
      reference: row.reference,
      status: row.status,
      totalInPence: row.total_in_pence,
      paymentReference: row.payment_reference,
    };
  }

  async cancelOrder(orderId: string): Promise<void> {
    await this.transition(orderId, 'cancelled', 'pending', 'order.cancelled');
  }

  async expireOrder(orderId: string): Promise<void> {
    await this.transition(orderId, 'expired', 'awaiting_payment', 'order.expired');
  }

  async expireDueReservations(now: Date): Promise<{ expired: number }> {
    const at = now.toISOString();
    const due = (
      await this.db
        .prepare(
          "select id from orders where status = 'awaiting_payment' and julianday(reservation_expires_at) <= julianday(?1)",
        )
        .bind(at)
        .all<{ id: string }>()
    ).results;

    let expired = 0;
    for (const row of due) {
      const results = await this.db.batch([
        this.db
          .prepare(
            "update orders set status = 'expired', updated_at = ?1 where id = ?2 and status = 'awaiting_payment' and julianday(reservation_expires_at) <= julianday(?3)",
          )
          .bind(at, row.id, at),
        // Guarded audit: written only when this statement's update actually
        // moved the row, so a second sweep records nothing.
        this.db
          .prepare(
            'insert into audit_log (id, actor_email, action, entity_type, entity_id, summary, occurred_at) ' +
              'select ?1, ?2, ?3, ?4, ?5, ?6, ?7 where exists (select 1 from orders where id = ?5 and status = ?8 and updated_at = ?9)',
          )
          .bind(
            this.newId('aud'),
            'system:reservation-sweep',
            'order.expired',
            'order',
            row.id,
            'Expired by reservation sweep',
            at,
            'expired',
            at,
          ),
      ]);
      if (((results[0]?.meta?.changes ?? 0) as number) === 1) expired += 1;
    }
    return { expired };
  }

  async listReconciliationCandidates(
    provider: string,
    now: Date,
    limit: number,
  ): Promise<ReconciliationCandidate[]> {
    // Timestamps are CHECK-constrained to one canonical ISO-8601 UTC format,
    // so a plain string comparison orders them correctly AND stays sargable.
    // That matters: `julianday(reservation_expires_at) > julianday(?)` forces
    // the planner to drop the range and use only `status`, whereas this form
    // searches the accepted 0010 index on both columns and gets the ORDER BY
    // from the index too. Verified with EXPLAIN QUERY PLAN:
    //   SEARCH orders USING INDEX orders_status_reservation_expires_at_idx
    //     (status=? AND reservation_expires_at>?)
    const rows = await this.db
      .prepare(
        'select id, reference, payment_reference, reservation_expires_at from orders ' +
          "where status = 'awaiting_payment' " +
          'and payment_provider = ?1 ' +
          'and payment_reference is not null ' +
          'and reservation_expires_at > ?2 ' +
          'order by reservation_expires_at asc limit ?3',
      )
      .bind(provider, now.toISOString(), limit)
      .all<{
        id: string;
        reference: string;
        payment_reference: string;
        reservation_expires_at: string;
      }>();

    return rows.results.map((row) => ({
      orderId: row.id,
      reference: row.reference,
      paymentReference: row.payment_reference,
      reservationExpiresAt: row.reservation_expires_at,
    }));
  }

  async listPendingStartCandidates(
    olderThan: Date,
    limit: number,
  ): Promise<PendingStartCandidate[]> {
    // Canonical ISO-8601 UTC timestamps only (schema CHECK), so the string
    // comparison orders correctly and matches `created_at` scans cheaply -
    // these are a tiny slice of orders and the batch bound caps the cost.
    const rows = await this.db
      .prepare(
        'select id, reference, total_in_pence, created_at from orders ' +
          "where status = 'pending' and payment_reference is null and created_at <= ?1 " +
          'order by created_at asc limit ?2',
      )
      .bind(olderThan.toISOString(), limit)
      .all<{ id: string; reference: string; total_in_pence: number; created_at: string }>();

    return rows.results.map((row) => ({
      orderId: row.id,
      reference: row.reference,
      totalInPence: row.total_in_pence,
      createdAt: row.created_at,
    }));
  }

  async attachRecoveredCheckout(input: RecoveredCheckoutAttach): Promise<AcquireReservationResult> {
    // Deliberately NOT beginPayment: no provider call is made here, because
    // the checkout already exists. The SAME atomic gate decides, so capacity
    // is checked at the instant of the transition exactly as on the normal
    // path, and a basket that no longer fits returns a reason instead of
    // throwing - the recovery pass decides what to do about that.
    const now = this.now();
    const acquired = await createD1InventoryReservations(this.db).acquireReservation({
      orderId: input.orderId,
      now,
      expiresAt: input.expiresAt,
      provider: input.provider,
      reference: input.checkoutId,
      hostedUrl: input.hostedUrl,
    });
    if (!acquired.acquired) return acquired;

    // Same guarded audit shape as beginPayment: written only if the exact
    // row state this acquisition wrote is still there, and never blaming a
    // checkout event on a customer actor.
    const at = now.toISOString();
    await this.db
      .prepare(
        'insert into audit_log (id, actor_email, action, entity_type, entity_id, summary, occurred_at) ' +
          'select ?1, ?2, ?3, ?4, ?5, ?6, ?7 where exists (select 1 from orders where id = ?5 and status = ?8 and updated_at = ?9)',
      )
      .bind(
        this.newId('aud'),
        'system:checkout-start-recovery',
        'order.awaiting_payment',
        'order',
        input.orderId,
        `Recovered an interrupted checkout start for ${input.checkoutId}`,
        at,
        'awaiting_payment',
        at,
      )
      .run();

    return acquired;
  }

  // -- helpers -------------------------------------------------------------

  private normaliseItems(items: ReadonlyArray<CheckoutItemInput>): CheckoutItemInput[] {
    if (items.length === 0) throw new ValidationError({ items: 'Choose at least one ticket.' });
    if (items.length > 10) throw new ValidationError({ items: 'Too many ticket types in one order.' });

    // Duplicate lines are rejected outright: 3 + 3 must never slip past a
    // maxPerOrder of 5.
    const seen = new Set<string>();
    for (const item of items) {
      if (seen.has(item.ticketTypeId)) {
        throw new ValidationError({ items: 'Each ticket type may appear only once.' });
      }
      seen.add(item.ticketTypeId);
    }

    return items.map((item) => {
      if (!/^[A-Za-z0-9_-]+$/.test(item.ticketTypeId)) {
        throw new ValidationError({ items: 'One of the ticket types is not valid.' });
      }
      if (!Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > MAX_LINE_QUANTITY) {
        throw new ValidationError({ items: 'Ticket quantities must be whole numbers between 1 and 99.' });
      }
      return { ticketTypeId: item.ticketTypeId, quantity: item.quantity };
    });
  }

  /**
   * Sellability + serial availability for the whole basket, checked before
   * any reservation is activated. This is ordinary request correctness, not
   * the AMPED-06C concurrency guarantee.
   */
  private async assertReservable(order: OrderRow): Promise<void> {
    const event = await this.db
      .prepare('select status, ticketing_mode from events where id = ?1')
      .bind(order.event_id)
      .first<{ status: string; ticketing_mode: string }>();
    if (!event) throw new NotFoundError('That gig does not exist.');
    if (event.status !== 'published' || event.ticketing_mode !== 'internal') {
      throw new ConflictError('This gig is not on sale.');
    }

    const lines = (
      await this.db
        .prepare(
          'select oi.ticket_type_id, oi.quantity, tt.name, tt.visibility, tt.sales_open_at, tt.sales_close_at ' +
            'from order_items oi join ticket_types tt on tt.id = oi.ticket_type_id where oi.order_id = ?1',
        )
        .bind(order.id)
        .all<{
          ticket_type_id: string;
          quantity: number;
          name: string;
          visibility: string;
          sales_open_at: string | null;
          sales_close_at: string | null;
        }>()
    ).results;
    if (lines.length === 0) {
      throw new ValidationError({ items: 'This order has no ticket lines.' });
    }

    const now = this.now();
    for (const line of lines) {
      if (line.visibility !== 'public') {
        throw new ConflictError('That ticket type is not on public sale.');
      }
      if (line.sales_open_at !== null && Date.parse(line.sales_open_at) > now.getTime()) {
        throw new ConflictError(`Sales for ${line.name} have not opened yet.`);
      }
      if (line.sales_close_at !== null && Date.parse(line.sales_close_at) <= now.getTime()) {
        throw new ConflictError(`Sales for ${line.name} have closed.`);
      }
    }

    const inventory = await createD1TicketInventoryService(this.db, this.now).publicInventory([
      order.event_id,
    ]);
    const available = new Map(
      (inventory.inventoryByEvent.get(order.event_id) ?? []).map((entry) => [
        entry.ticketType.id,
        entry.available,
      ]),
    );
    for (const line of lines) {
      const left = available.get(line.ticket_type_id) ?? 0;
      if (line.quantity > left) {
        throw new ConflictError(`Only ${left} left for ${line.name}.`);
      }
    }
  }

  /** The persisted paid_at, for reporting an already-paid order faithfully. */
  private async paidAtFor(orderId: string): Promise<string | undefined> {
    const row = await this.db
      .prepare('select paid_at from orders where id = ?1')
      .bind(orderId)
      .first<{ paid_at: string | null }>();
    return row?.paid_at ?? undefined;
  }

  private async loadOrder(orderId: string): Promise<OrderRow> {
    const row = await this.db
      .prepare(
        'select id, reference, event_id, status, total_in_pence, customer_email, reservation_expires_at from orders where id = ?1',
      )
      .bind(orderId)
      .first<OrderRow>();
    if (!row) throw new NotFoundError('That order does not exist.');
    return row;
  }

  /** A conditional, status-checked transition - never an unrestricted setter. */
  private async transition(
    orderId: string,
    to: 'cancelled' | 'expired',
    from: OrderStatus,
    action: string,
  ): Promise<void> {
    const order = await this.loadOrder(orderId);
    if (order.status === to) return;
    if (order.status !== from) {
      throw new ValidationError({ status: `An order in ${order.status} cannot become ${to}.` });
    }
    const at = this.stamp();
    const results = await this.db.batch([
      this.db
        .prepare('update orders set status = ?1, updated_at = ?2 where id = ?3 and status = ?4')
        .bind(to, at, orderId, from),
      this.audit(action, orderId, `${to === 'cancelled' ? 'Cancelled' : 'Expired'} ${order.reference}`, at),
    ]);
    if (((results[0]?.meta?.changes ?? 0) as number) === 0) {
      throw new ConflictError('This order changed. Reload and try again.');
    }
  }

  /** `AMP-YY-NNNNN`: London year, cryptographically random five digits. */
  private reference(): string {
    if (this.referenceSource) return this.referenceSource();
    const year = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/London',
      year: '2-digit',
    }).format(this.now());
    const random = crypto.getRandomValues(new Uint32Array(1))[0]! % 100_000;
    return `AMP-${year}-${String(random).padStart(5, '0')}`;
  }

  private audit(action: string, orderId: string, summary: string, at: string): D1PreparedStatement {
    // The actor is the checkout itself: no customer PII is written to audit.
    return this.db
      .prepare(AUDIT_SQL)
      .bind(this.newId('aud'), 'checkout', action, 'order', orderId, summary, at);
  }

  private stamp(): string {
    const value = Math.max(this.now().getTime(), this.lastStamp + 1);
    this.lastStamp = value;
    return new Date(value).toISOString();
  }
}

/**
 * The return URL must be absolute and http(s), and must come from the server.
 *
 * A relative path is not a programming style question here: SumUp rejects one,
 * and silently "fixing" it against a guessed origin would send customers back
 * to the wrong site. A bad value is a server misconfiguration, so it fails
 * before any provider call and therefore before any reservation exists.
 */
function assertAbsoluteReturnUrl(returnUrl: string): void {
  let parsed: URL;
  try {
    parsed = new URL(returnUrl);
  } catch {
    throw new Error('The checkout return URL was not absolute.');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('The checkout return URL was not an http(s) URL.');
  }
}

/**
 * The provider's expiry must be usable as the local reservation boundary.
 *
 * Two failures matter and neither may be papered over:
 *  - An unparseable timestamp would make SQLite's `julianday()` return NULL,
 *    so the hold would never count as active and the stock would leak.
 *  - An already-past expiry would reserve nothing for the same reason.
 *
 * Both are refused BEFORE the reservation is acquired, leaving the order
 * `pending` with no hold. Widening the local window to compensate is exactly
 * the second clock this slice removed, so it is deliberately not an option.
 */
function assertUsableProviderExpiry(expiresAt: string, now: Date): void {
  const parsed = Date.parse(expiresAt);
  if (!Number.isFinite(parsed)) {
    throw new Error('The payment provider returned an unusable checkout expiry.');
  }
  if (parsed <= now.getTime()) {
    throw new Error('The payment provider returned a checkout that had already expired.');
  }
}

/** Only the unique-reference failure is retried; other errors are surfaced. */
export function isReferenceCollision(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /unique constraint failed: orders\.reference/i.test(message);
}

/** Build the D1 order mutation service against a resolved binding. */
export function createD1OrderMutations(
  db: D1Database,
  clock?: () => Date,
  newId?: IdFactory,
  referenceSource?: () => string,
): OrderMutationService {
  return new D1OrderMutations(db, clock, newId, referenceSource);
}
