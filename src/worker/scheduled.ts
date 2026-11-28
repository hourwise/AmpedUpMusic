/**
 * Scheduled orchestration (AMPED-06B, extended by AMPED-07D and AMPED-08C1).
 *
 * Orchestration only: it asks the service layer to do its passes and reports
 * what happened. All SQL, all reservation semantics, all payment verification
 * and the whole email outbox live behind `src/services/**`.
 *
 * ORDER IS LOAD-BEARING
 * Reconciliation runs BEFORE expiry, every time. Reversed, a customer who
 * genuinely paid but whose webhook never arrived would have their hold
 * expired and their tickets resold moments before the reconciler would have
 * rescued them. Paying first costs nothing and closes that window; the sweep
 * then expires whatever is genuinely abandoned. Email intent recovery runs
 * after credential recovery (a confirmation requires every ticket's durable
 * credential), and delivery runs last because it is the only step that could
 * ever leave the process.
 *
 * CADENCE
 * The existing five-minute cron is already the right rate and is unchanged.
 * It is derived from the accepted lifecycle, not from convenience: a hold
 * lasts 30 minutes, so every order gets roughly six reconciliation attempts
 * before it can lapse, and a dropped webhook is recovered within five minutes
 * rather than at the end of the window.
 *
 * FAILURE ISOLATION
 * A runtime with no SumUp credentials must still expire holds - otherwise a
 * missing secret would silently take stock off sale. Reconciliation is
 * therefore allowed to be skipped, never to fail the run. The same principle
 * applies to email: with no transport configured the pass identifies work and
 * sends nothing, rather than churning unsendable rows.
 */

import {
  getEmailDeliveryPass,
  getPaymentDiscrepancyDetection,
  getPaymentReconciliation,
  getPaymentStartRecovery,
  getReservationMaintenance,
  getTicketIssuance,
  getTicketCredentials,
} from '@/services/index.ts';
import {
  reconcileSumUpPayments,
  type ReconciliationSummary,
} from '@/services/payments/reconciliation.ts';
import {
  detectPaymentDiscrepancies,
  type DiscrepancyDetectionSummary,
} from '@/services/payments/discrepancy-detection.ts';
import {
  recoverInterruptedCheckoutStarts,
  type StartRecoverySummary,
} from '@/services/payments/start-recovery.ts';
import { PaymentConfigurationError } from '@/services/payments/sumup/types.ts';
import type { FulfilmentRecoverySummary } from '@/services/tickets/issuance.ts';
import type { CredentialRecoverySummary } from '@/services/tickets/credentials.ts';
import type { EmailDeliveryPassSummary } from '@/services/email/runner.ts';

export interface ScheduledTaskSummary {
  /** Null when SumUp is not configured in this runtime. */
  startRecovery: StartRecoverySummary | null;
  /** Null when SumUp is not configured in this runtime. */
  reconciliation: ReconciliationSummary | null;
  expired: number;
  /** Null when SumUp is not configured in this runtime. */
  discrepancies: DiscrepancyDetectionSummary | null;
  fulfilment: FulfilmentRecoverySummary;
  credentials: CredentialRecoverySummary;
  /**
   * Email-intent recovery plus the (provider-gated, read-only by default)
   * delivery step. In AMPED-08C1 no transport is configured, so this performs
   * zero external sends and marks no delivery accepted.
   */
  email: EmailDeliveryPassSummary;
}

export async function runScheduledTasks(now: Date = new Date()): Promise<ScheduledTaskSummary> {
  // 0. Resolve checkout starts that never got a provider reference. First,
  //    because an order it attaches becomes a reconciliation candidate within
  //    the same run, and one it cancels is one fewer half-started order.
  const startRecovery = await recoverStartsIfConfigured(now);
  // 1. Rescue payments whose hold is still live. First of the payers, always.
  const reconciliation = await reconcileIfConfigured(now);
  // 2. Bookkeeping for holds that have run out.
  const { expired } = await getReservationMaintenance().expireDueReservations(now);
  // 3. Record money we can no longer attach to an order.
  //
  //    Last by preference, not by necessity. The expiry boundary is the
  //    timestamp itself, not the sweep, so detection sees the same lapsed
  //    orders either way - running it after the sweep merely means the rows
  //    it records already read `expired`, which is tidier for an operator.
  //    A test pins that the ordering does not change the outcome.
  const discrepancies = await detectIfConfigured(now);
  // 4. Recover the crash window after paid state was recorded. This pass is
  // provider-independent and scans only the indexed incomplete paid queue.
  const fulfilment = await getTicketIssuance().recoverPending();
  const credentials = await getTicketCredentials().recoverMissing();
  // 5. Create missing ticket-confirmation intents (crash window between
  //    fulfilment and intent creation) and identify due deliveries. The
  //    accepted order is preserved: email-intent recovery runs after
  //    credential recovery and the delivery step runs last. With no email
  //    transport configured this performs zero external sends and leaves
  //    unsendable rows untouched rather than churning them every five
  //    minutes.
  const email = await getEmailDeliveryPass().run(now);
  return { startRecovery, reconciliation, expired, discrepancies, fulfilment, credentials, email };
}

async function recoverStartsIfConfigured(now: Date): Promise<StartRecoverySummary | null> {
  let seam: ReturnType<typeof getPaymentStartRecovery>;
  try {
    seam = getPaymentStartRecovery();
  } catch (error) {
    if (error instanceof PaymentConfigurationError) return null;
    throw error;
  }
  return recoverInterruptedCheckoutStarts({
    orders: seam.orders,
    reads: seam.reads,
    verifier: seam.verifier,
    store: seam.store,
    merchantCode: seam.merchantCode,
    fulfilment: seam.fulfilment,
    now: () => now,
  });
}

async function detectIfConfigured(now: Date): Promise<DiscrepancyDetectionSummary | null> {
  let seam: ReturnType<typeof getPaymentDiscrepancyDetection>;
  try {
    seam = getPaymentDiscrepancyDetection();
  } catch (error) {
    if (error instanceof PaymentConfigurationError) return null;
    throw error;
  }
  return detectPaymentDiscrepancies({ store: seam.store, verifier: seam.verifier, now: () => now });
}

async function reconcileIfConfigured(now: Date): Promise<ReconciliationSummary | null> {
  let seam: ReturnType<typeof getPaymentReconciliation>;
  try {
    seam = getPaymentReconciliation();
  } catch (error) {
    if (error instanceof PaymentConfigurationError) return null;
    throw error;
  }

  return reconcileSumUpPayments({
    orders: seam.orders,
    verifier: seam.verifier,
    fulfilment: seam.fulfilment,
    now: () => now,
  });
}
