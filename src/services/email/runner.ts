/**
 * One scheduled email-delivery pass (AMPED-08C1).
 *
 * The pass runs after credential recovery in the scheduler and does exactly
 * two things:
 *
 *   1. Intent recovery — bounded, idempotent creation of missing
 *      ticket-confirmation intents for paid, fully fulfilled, fully
 *      credentialised orders. A crash between ticket completion and intent
 *      creation heals here.
 *   2. Delivery — identifies due deliveries and, if a transport is
 *      configured, claims each one, renders from the frozen payload and hands
 *      it to the provider-independent transport, recording the result class.
 *
 * NO TRANSPORT IS CONFIGURED IN 08C1. The pass then performs zero external
 * sends, marks nothing accepted, and does not claim or count an attempt: a
 * row that cannot be sent yet is identified once per pass, not churned every
 * five minutes. AMPED-08C2 supplies the Resend adapter; nothing else changes.
 *
 * AMPED-R5 adds `runForOrder`: the same claiming attempt scoped to one order,
 * fired by the webhook's waitUntil the moment tickets exist. Both entry
 * points share one claim/lease fence, so immediate and scheduled passes can
 * race freely - exactly one of them sends.
 *
 * ORDERING WITHIN THE PASS IS DELIBERATE
 * Recovering an intent never sends. Sending only ever happens through the
 * claim/lease primitive, one delivery at a time, with results recorded under
 * a fencing token. A worker that loses its lease mid-send writes nothing —
 * the reclaiming attempt owns the outcome.
 */

import type { TicketTokenService } from '../tickets/token.ts';
import {
  EMAIL_CLAIM_LEASE_MS,
  EMAIL_DUE_BATCH_LIMIT,
  EMAIL_INTENT_RECOVERY_LIMIT,
  type EmailDeliveryService,
  type EmailIntentRecoverySummary,
  type EnsureIntentResult,
} from './deliveries.ts';
import {
  isTicketConfirmationPayload,
  renderTicketConfirmation,
  type TicketConfirmationPayload,
} from './render.ts';
import type { EmailTransport, TransportResult } from './transport.ts';

export interface EmailDeliveryPassSummary {
  intents: EmailIntentRecoverySummary;
  /** Expired claims flipped back to retryable before this pass. */
  leasesRequeued: number;
  heldForSafety: number;
  /** Due deliveries identified. Read-only when no transport is configured. */
  identified: number;
  /** Deliveries actually handed to a transport this pass. */
  attempted: number;
  accepted: number;
  retryable: number;
  permanentFailures: number;
  ambiguous: number;
  /** The provider name, or null when no transport is configured. */
  transport: string | null;
}

export interface EmailDeliveryPass {
  run(now: Date): Promise<EmailDeliveryPassSummary>;
  /**
   * AMPED-R5: the same pass scoped to one order, run right after a payment
   * transition issues tickets (the webhook's waitUntil). Ensures the intent,
   * then attempts only THAT order's due deliveries through the identical
   * claim/lease primitive - if the scheduled pass claims first, this finds
   * nothing claimable and sends nothing, and vice versa. The cron run stays
   * the backstop; this only moves the common case forward by minutes.
   */
  runForOrder(orderId: string, now: Date): Promise<EmailOrderDeliverySummary>;
}

/** The parts of a pass summary that a single delivery attempt can move. */
type DeliveryCounters = Pick<
  EmailDeliveryPassSummary,
  'attempted' | 'accepted' | 'retryable' | 'permanentFailures' | 'ambiguous'
>;

export interface EmailOrderDeliverySummary extends DeliveryCounters {
  /** What ensuring this order's intent found (or that it is not eligible). */
  intent: EnsureIntentResult['outcome'];
  /** Due deliveries this order had at check time. */
  identified: number;
  transport: string | null;
}

export interface EmailDeliveryPassDeps {
  deliveries: EmailDeliveryService;
  /**
   * Resolved lazily so a runtime without the signing secret can still recover
   * intents; the token service is only needed when a send is actually
   * attempted.
   */
  tokens: () => TicketTokenService;
  /**
   * Null means "no provider is configured". See the file header: zero sends,
   * no claims, nothing marked accepted.
   */
  transport: EmailTransport | null;
}

export function createEmailDeliveryPass(deps: EmailDeliveryPassDeps): EmailDeliveryPass {
  async function run(now: Date): Promise<EmailDeliveryPassSummary> {
    const started = performance.now();
    const currentTime = () => new Date(now.getTime() + (performance.now() - started));
    const intents = await deps.deliveries.recoverMissingIntents(EMAIL_INTENT_RECOVERY_LIMIT, now);
    const leasesRequeued = await deps.deliveries.requeueAbandonedLeases(now);
    const heldForSafety = await deps.deliveries.holdUnsafeDeliveries(now);
    const dueIds = await deps.deliveries.listDueIds(now, EMAIL_DUE_BATCH_LIMIT);
    const summary: EmailDeliveryPassSummary = {
      intents,
      leasesRequeued,
      heldForSafety,
      identified: dueIds.length,
      attempted: 0,
      accepted: 0,
      retryable: 0,
      permanentFailures: 0,
      ambiguous: 0,
      transport: deps.transport?.name ?? null,
    };
    if (!deps.transport) return summary;
    for (const id of dueIds) await attempt(id, summary, now, currentTime);
    return summary;
  }

  async function runForOrder(orderId: string, now: Date): Promise<EmailOrderDeliverySummary> {
    const started = performance.now();
    const currentTime = () => new Date(now.getTime() + (performance.now() - started));
    // The intent lands even when no transport can send right now - the same
    // crash window that could interrupt ticketing never interrupts this.
    const intent = await deps.deliveries.ensureConfirmationIntent(orderId, now);
    const summary: EmailOrderDeliverySummary = {
      intent: intent.outcome,
      identified: 0,
      attempted: 0,
      accepted: 0,
      retryable: 0,
      permanentFailures: 0,
      ambiguous: 0,
      transport: deps.transport?.name ?? null,
    };
    if (!deps.transport || intent.outcome === 'not_eligible') return summary;
    const dueIds = await deps.deliveries.listDueIdsForOrder(orderId, now, EMAIL_DUE_BATCH_LIMIT);
    summary.identified = dueIds.length;
    for (const id of dueIds) await attempt(id, summary, now, currentTime);
    return summary;
  }

  /**
   * Claim and attempt one delivery. The scheduled pass and the immediate
   * post-payment pass both come through here, so the claim/lease fence is
   * the single thing deciding who sends: run the same order's pass twice
   * concurrently and exactly one claim wins, the other finds the row claimed
   * and sends nothing.
   */
  async function attempt(
    id: string,
    counters: DeliveryCounters,
    now: Date,
    currentTime: () => Date,
  ): Promise<void> {
    const transport = deps.transport;
    if (!transport) return;
    const token = `claim_${crypto.randomUUID()}`;
    const delivery = await deps.deliveries.claim(id, { token, now, leaseMs: EMAIL_CLAIM_LEASE_MS });
    if (!delivery) return;

    let payload: TicketConfirmationPayload;
    try {
      payload = parsePayload(delivery.payload);
    } catch {
      // The payload is frozen; if it cannot be validated, retrying will not
      // help. Recorded as permanent rather than churned forever.
      await record(deps, counters, id, token, {
        class: 'permanent_failure',
        errorCode: 'payload_unreadable',
        errorMessage: 'Stored payload failed validation.',
      }, now, transport.name);
      return;
    }

    let rendered;
    try {
      rendered = await renderTicketConfirmation(payload, deps.tokens());
    } catch (error) {
      // Nothing has left the process, so another attempt is safe once the
      // cause (for example a missing signing secret) is fixed.
      await record(deps, counters, id, token, {
        class: 'retryable',
        errorCode: 'render_failed',
        errorMessage: error instanceof Error ? error.name : 'unknown',
      }, now, transport.name);
      return;
    }

    // A refund, cancellation or lease expiry during rendering vetoes the send.
    if (!await deps.deliveries.canSendClaim(id, token, currentTime())) return;
    counters.attempted += 1;
    let result: TransportResult;
    try {
      result = await transport.send({
        to: delivery.recipient,
        subject: rendered.subject,
        text: rendered.text,
        html: rendered.html,
        attachments: rendered.attachments,
        idempotencyKey: delivery.idempotencyKey,
      });
    } catch (error) {
      // The adapter contract says results are translated, not thrown. If it
      // threw anyway we cannot know whether the provider saw the message,
      // so the truthful class is `ambiguous` — never `retryable`, which
      // could double-send.
      result = {
        class: 'ambiguous',
        errorCode: 'transport_threw',
        errorMessage: error instanceof Error ? error.name : 'unknown',
      };
    }

    await record(deps, counters, id, token, result, now, transport.name);
  }

  return { run, runForOrder };
}

async function record(
  deps: EmailDeliveryPassDeps,
  counters: DeliveryCounters,
  id: string,
  token: string,
  result: TransportResult,
  now: Date,
  providerName: string,
): Promise<void> {
  let applied: boolean;
  try {
    applied = await deps.deliveries.recordResult(id, token, result, { now, providerName });
  } catch (error) {
    // A recording failure must not abort the whole pass: the delivery stays
    // claimed until its lease expires and is then recovered like any other
    // abandoned attempt.
    console.warn(JSON.stringify({
      at: 'email-delivery',
      event: 'record-failed',
      kind: error instanceof Error ? error.name : 'unknown',
    }));
    return;
  }
  if (!applied) return; // The lease was lost mid-send; the reclaiming attempt owns it.
  switch (result.class) {
    case 'accepted':
      counters.accepted += 1;
      break;
    case 'retryable':
      counters.retryable += 1;
      break;
    case 'permanent_failure':
      counters.permanentFailures += 1;
      break;
    case 'ambiguous':
      counters.ambiguous += 1;
      break;
  }
}

class UnreadablePayloadError extends Error {}

function parsePayload(payload: string): TicketConfirmationPayload {
  let value: unknown;
  try {
    value = JSON.parse(payload);
  } catch {
    throw new UnreadablePayloadError('email payload is not JSON');
  }
  if (!isTicketConfirmationPayload(value)) {
    throw new UnreadablePayloadError('email payload does not match the ticket-confirmation contract');
  }
  return value;
}
