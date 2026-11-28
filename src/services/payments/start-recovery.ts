/**
 * Interrupted-checkout-start recovery (AMPED-R5).
 *
 * WHY THIS EXISTS
 * `startHostedCheckout` calls SumUp's create endpoint and then activates the
 * local hold. When the create call fails in a NON-definitive way (transport
 * error, timeout, an unreadable response that may still have been processed),
 * the order stays `pending` with no `payment_reference` and no hosted URL.
 * The customer's browser may have nothing to show, but a real checkout may
 * exist at SumUp - one the customer can still complete, whose webhook would
 * then arrive for an order that never held stock. Nothing else in the system
 * ever looks at those orders again: the reconciler only asks about orders
 * that already hold a `payment_reference`.
 *
 * WHAT THIS DOES
 * On a timer, for each pending order older than a grace period with no
 * provider reference, ask SumUp's READ-ONLY list endpoint by our own order
 * reference and follow exactly one of:
 *
 *  - no checkout exists and the order is older than the cancel age
 *      -> cancel it (`pending -> cancelled`, audit `order.cancelled`), so the
 *         browser poll reports `failed` and the customer can start fresh;
 *  - PENDING and not expired
 *      -> attach through the SAME atomic capacity gate `beginPayment` uses;
 *         if the basket no longer fits the order is left to the existing
 *         discrepancy/expiry handling and the URL is never exposed;
 *  - PAID
 *      -> the SAME verified path as every other payment: authoritative
 *         retrieval, correlation, and `applyVerifiedPayment` as the one
 *         writer to `paid`; money that cannot be attached becomes existing
 *         discrepancy evidence, never a local guess;
 *  - FAILED or EXPIRED
 *      -> cancel, same as "never existed" once the grace has passed.
 *
 * WHAT IT IS NOT
 * No new payment authority, no new writer to `paid`, and structurally no way
 * to CREATE anything at SumUp: the injected dependency type contains only
 * read methods. `createCheckout` is unreachable from this file by typing,
 * not by convention - a second create POST per attempt remains impossible.
 */

import type {
  OrderMutationService,
  PaymentCorrelationSnapshot,
  PendingStartCandidate,
} from '../orders/service.ts';
import type { TicketIssuanceService } from '../tickets/issuance.ts';
import { discrepancyIdentityKey, type DiscrepancyKind, type DiscrepancyStore } from './discrepancies.ts';
import type { SumUpCheckoutPayload } from './sumup/types.ts';
import {
  correlateCheckout,
  type CorrelationFailure,
  type ProviderPaymentEvidence,
  type SumUpPaymentVerifier,
} from './sumup/verification.ts';

/**
 * Don't ask SumUp about an order until this much time has passed.
 *
 * A few seconds after a create the request may simply still be in flight;
 * recovery is for orders that will never be resolved by their own request.
 */
export const START_RECOVERY_GRACE_MS = 2 * 60_000;

/**
 * Cancel a reference-less `pending` order once SumUp has definitively no
 * checkout for it and this much time has passed.
 *
 * The wait covers the real race: a create POST whose response was lost in
 * transit but which SumUp did process a moment later. Cancelling the instant
 * one list call returns nothing would cancel orders whose checkout is about
 * to appear.
 */
export const START_RECOVERY_CANCEL_MS = 10 * 60_000;

export const START_RECOVERY_BATCH_SIZE = 20;
export const START_RECOVERY_CONCURRENCY = 4;

/**
 * The read-only slice of the SumUp client this pass is allowed to use.
 *
 * `SumUpClient` satisfies it; this type cannot be widened into one, because
 * it has no `createCheckout`. That is the guarantee the packet demands,
 * enforced by the compiler rather than by care.
 */
export interface SumUpCheckoutReads {
  findCheckoutsByReference(reference: string): Promise<SumUpCheckoutPayload[]>;
  getCheckout(checkoutId: string): Promise<SumUpCheckoutPayload>;
}

/** Counters only - no references, no customer data, nothing attacker-shaped. */
export interface StartRecoverySummary {
  examined: number;
  /** Candidates for which SumUp reported exactly one usable checkout. */
  found: number;
  /** Attached to a live hold (PENDING found and the basket still fit). */
  attached: number;
  /** Verified PAID and transitioned to paid by THIS run. */
  paid: number;
  /** Verified PAID, but another path had already paid it. */
  alreadyPaid: number;
  cancelled: number;
  /** No checkout at SumUp yet and the cancel age is not reached. */
  waiting: number;
  /** Left untouched for the existing expiry/discrepancy handling. */
  leftAlone: number;
  /** SumUp reported several checkouts for one reference: never guess. */
  ambiguous: number;
  /** Money SumUp may hold that this run could not credit (recorded). */
  discrepancies: number;
  /** Could not reach or read SumUp. Nothing was decided. Retry next tick. */
  retrievalFailures: number;
}

export interface StartRecoveryOptions {
  orders: OrderMutationService;
  reads: SumUpCheckoutReads;
  verifier: SumUpPaymentVerifier;
  store: DiscrepancyStore;
  merchantCode: string;
  fulfilment?: TicketIssuanceService;
  now?: () => Date;
  batchSize?: number;
  concurrency?: number;
  /** Operational logging seam; defaults to console. Never audit, never PII. */
  log?: (event: string, detail?: Record<string, string | number>) => void;
}

const emptySummary = (): StartRecoverySummary => ({
  examined: 0,
  found: 0,
  attached: 0,
  paid: 0,
  alreadyPaid: 0,
  cancelled: 0,
  waiting: 0,
  leftAlone: 0,
  ambiguous: 0,
  discrepancies: 0,
  retrievalFailures: 0,
});

/** Same bounded runner the reconciler uses: small bursts against SumUp. */
async function mapBounded<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      const item = items[index];
      if (item === undefined) return;
      await worker(item);
    }
  });
  await Promise.all(runners);
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** SumUp appears to hold money when a transaction completed or it says PAID. */
function holdsMoney(evidence: ProviderPaymentEvidence): boolean {
  return evidence.transactionId !== null || evidence.status === 'PAID';
}

/** The same kind mapping the scheduled discrepancy detector applies. */
function kindFor(reason: CorrelationFailure | null): DiscrepancyKind {
  if (reason === 'amount-mismatch' || reason === 'amount-malformed') return 'amount_mismatch';
  if (reason !== null) return 'correlation_mismatch';
  // Correlated perfectly and still could not be credited: the money outlived
  // every hold we were willing to give it. Mirrors the detector, where a
  // `pending` local status classifies exactly this way.
  return 'paid_after_expiry';
}

export async function recoverInterruptedCheckoutStarts(
  options: StartRecoveryOptions,
): Promise<StartRecoverySummary> {
  const now = options.now ?? (() => new Date());
  const batchSize = options.batchSize ?? START_RECOVERY_BATCH_SIZE;
  const concurrency = options.concurrency ?? START_RECOVERY_CONCURRENCY;
  const log =
    options.log ??
    ((event, detail) => console.warn(JSON.stringify({ at: 'sumup-start-recovery', event, ...detail })));

  const nowDate = now();
  const summary = emptySummary();

  const candidates = await options.orders.listPendingStartCandidates(
    new Date(nowDate.getTime() - START_RECOVERY_GRACE_MS),
    batchSize,
  );
  summary.examined = candidates.length;
  if (candidates.length === 0) {
    log('run-complete', { ...summary });
    return summary;
  }

  const nowMs = nowDate.getTime();

  /**
   * Attach a found checkout via the SAME atomic gate as `beginPayment`.
   * The hosted URL is only ever persisted by a SUCCESSFUL acquisition; an
   * attach that does not fit leaves the order exactly as it was and exposes
   * nothing.
   *
   * `stale` means the order left `pending` under us between selection and
   * the gate - a concurrent webhook attached or paid it. That is not a
   * failure; it is the one writer to `paid` having already won, and the
   * verified path is still the correct way to read the outcome.
   */
  type AttachOutcome =
    | { readonly attached: true }
    | { readonly attached: false; readonly reason: 'expiry' | 'inventory' | 'stale' };

  const attach = async (
    candidate: PendingStartCandidate,
    checkout: SumUpCheckoutPayload,
  ): Promise<AttachOutcome> => {
    const expiresAt = text(checkout.valid_until);
    if (expiresAt === null || !Number.isFinite(Date.parse(expiresAt)) || Date.parse(expiresAt) <= nowMs) {
      return { attached: false, reason: 'expiry' };
    }
    const rawUrl = text(checkout.hosted_checkout_url);
    let hostedUrl: string | undefined;
    if (rawUrl !== null) {
      // Same rule as the original start path: a non-https URL is never sent
      // a customer to. It is dropped rather than fatal - the hold is still
      // worth having, and a paid webhook does not need the URL.
      let https = false;
      try {
        https = new URL(rawUrl).protocol === 'https:';
      } catch {
        https = false;
      }
      if (https) hostedUrl = rawUrl;
    }
    const acquired = await options.orders.attachRecoveredCheckout({
      orderId: candidate.orderId,
      provider: 'sumup',
      checkoutId: text(checkout.id) ?? '',
      expiresAt,
      ...(hostedUrl === undefined ? {} : { hostedUrl }),
    });
    if (acquired.acquired) return { attached: true };
    return { attached: false, reason: acquired.reason ?? 'stale' };
  };

  /** Record the existing financial-exception evidence. Idempotent by key. */
  const recordDiscrepancy = async (
    candidate: PendingStartCandidate,
    checkoutId: string,
    reason: CorrelationFailure | null,
    evidence: ProviderPaymentEvidence,
    checkout: SumUpCheckoutPayload,
  ) => {
    const expiresAt = text(checkout.valid_until);
    const identityKey = discrepancyIdentityKey({
      provider: 'sumup',
      checkoutId,
      transactionId: evidence.transactionId,
    });
    const outcome = await options.store.record(
      {
        identityKey,
        orderId: candidate.orderId,
        provider: 'sumup',
        checkoutId,
        transactionId: evidence.transactionId,
        kind: kindFor(reason),
        providerAmountInPence: evidence.amountInPence,
        localAmountInPence: candidate.totalInPence,
        providerPaidAt: evidence.paidAt,
        // A reference-less pending order has no hold of its own; the
        // checkout's own lifetime is the honest boundary to record.
        reservationExpiresAt:
          expiresAt !== null && Number.isFinite(Date.parse(expiresAt)) ? expiresAt : nowDate.toISOString(),
      },
      nowDate,
    );
    summary.discrepancies += 1;
    log('discrepancy-recorded', { order: candidate.reference, created: outcome.created ? 1 : 0 });
  };

  const localSnapshot = (candidate: PendingStartCandidate, checkoutId: string): PaymentCorrelationSnapshot => ({
    orderId: candidate.orderId,
    reference: candidate.reference,
    status: 'pending',
    totalInPence: candidate.totalInPence,
    paymentReference: checkoutId,
  });

  const handlePaid = async (candidate: PendingStartCandidate, checkout: SumUpCheckoutPayload) => {
    const checkoutId = text(checkout.id);
    if (checkoutId === null) {
      summary.leftAlone += 1;
      return;
    }

    const attached = await attach(candidate, checkout);
    if (attached.attached || attached.reason === 'stale') {
      // Either we just attached, or the order left `pending` while we looked:
      // a concurrent webhook (or an earlier tick) already reference-linked or
      // paid it. Both go the SAME verified path as every other payment: the
      // verifier performs its own authoritative retrieval and correlation, and
      // `applyVerifiedPayment` remains the one writer to `paid`. This run
      // credits nothing the webhook could not have credited first - the
      // guarded update decides who wins, and the loser sees `already-paid`.
      const outcome = await options.verifier.verify(checkoutId);
      if (outcome.kind === 'paid') {
        const applied = await options.orders.applyVerifiedPayment(outcome.verified);
        if (applied.outcome === 'applied') summary.paid += 1;
        else if (applied.outcome === 'already-paid') summary.alreadyPaid += 1;
        else {
          summary.discrepancies += 1;
          log('verified-payment-not-applicable', { order: candidate.reference, status: applied.status });
        }
        if (applied.outcome !== 'not-applicable' && options.fulfilment) {
          try {
            await options.fulfilment.issuePaidOrder(applied.orderId);
          } catch (error) {
            log('ticket-fulfilment-failed', {
              kind: error instanceof Error ? error.name : 'unknown',
            });
          }
        }
        return;
      }
      if (outcome.kind === 'mismatch' && holdsMoney(outcome.evidence)) {
        await recordDiscrepancy(candidate, checkoutId, outcome.reason, outcome.evidence, checkout);
        return;
      }
      if (outcome.kind === 'retrieval-failed') summary.retrievalFailures += 1;
      else summary.leftAlone += 1;
      return;
    }

    // No hold could be credited - the basket no longer fits, or the
    // provider's own expiry is unusable or past. No URL is exposed and
    // nothing is paid locally; the money becomes the existing discrepancy
    // evidence, established from an authenticated retrieval exactly as
    // elsewhere.
    try {
      const payload = await options.reads.getCheckout(checkoutId);
      const outcome = correlateCheckout(payload, localSnapshot(candidate, checkoutId), options.merchantCode, now);
      if (outcome.kind === 'paid' || (outcome.kind === 'mismatch' && holdsMoney(outcome.evidence))) {
        const reason = outcome.kind === 'mismatch' ? outcome.reason : null;
        await recordDiscrepancy(candidate, checkoutId, reason, outcome.evidence, checkout);
      } else if (outcome.kind === 'retrieval-failed') {
        summary.retrievalFailures += 1;
      } else {
        summary.leftAlone += 1;
      }
    } catch (error) {
      summary.retrievalFailures += 1;
      log('retrieval-failed', {
        order: candidate.reference,
        kind: error instanceof Error ? error.name : 'unknown',
      });
    }
  };

  await mapBounded(candidates, concurrency, async (candidate) => {
    try {
      const found = await options.reads.findCheckoutsByReference(candidate.reference);
      if (found.length === 0) {
        const age = nowMs - Date.parse(candidate.createdAt);
        if (age >= START_RECOVERY_CANCEL_MS) {
          await options.orders.cancelOrder(candidate.orderId);
          summary.cancelled += 1;
          log('cancelled', { order: candidate.reference, reason: 'no-checkout' });
        } else {
          summary.waiting += 1;
        }
        return;
      }
      if (found.length > 1) {
        // More than one checkout for one reference is a state we refuse to
        // interpret: attaching the wrong one or cancelling over real money
        // are both worse than another tick of waiting.
        summary.ambiguous += 1;
        log('ambiguous-reference', { order: candidate.reference, count: found.length });
        return;
      }

      const checkout = found[0]!;
      const status = text(checkout.status);
      if (status === null) {
        summary.leftAlone += 1;
        return;
      }
      summary.found += 1;

      switch (status.toUpperCase()) {
        case 'PENDING': {
          const attached = await attach(candidate, checkout);
          if (attached.attached) {
            summary.attached += 1;
            log('attached', { order: candidate.reference });
          } else {
            // Does not fit, provider expiry unusable, or a concurrent writer
            // already moved the order: in every case the existing expiry and
            // discrepancy handling owns it from here, not this pass.
            summary.leftAlone += 1;
          }
          return;
        }
        case 'PAID':
          await handlePaid(candidate, checkout);
          return;
        case 'FAILED':
        case 'EXPIRED': {
          // The customer is gone and nothing is owed: the same `pending ->
          // cancelled` edge the original start path uses for definitive
          // failures, which also makes the browser poll report `failed`.
          await options.orders.cancelOrder(candidate.orderId);
          summary.cancelled += 1;
          log('cancelled', { order: candidate.reference, reason: status.toUpperCase() });
          return;
        }
        default:
          // An unknown future status is not ours to interpret. Retry next
          // tick; the order is still `pending` and harmless.
          summary.leftAlone += 1;
          return;
      }
    } catch (error) {
      // One bad order must never strand the rest of the batch. Transport,
      // timeout and protocol failures all mean "we do not know" - explicitly
      // NOT "no checkout exists". Nothing was decided, the order stays
      // `pending` untouched, and the same order is examined again next tick.
      // A misread response can therefore never cancel an order.
      summary.retrievalFailures += 1;
      log('candidate-failed', {
        order: candidate.reference,
        kind: error instanceof Error ? error.name : 'unknown',
      });
    }
  });

  log('run-complete', { ...summary });
  return summary;
}
