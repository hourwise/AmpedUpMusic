/**
 * Send an order's due ticket emails now, not on the next cron tick.
 *
 * Shared by the SumUp webhook (AMPED-R5, after a booked payment) and the admin
 * resend route (after queuing a corrected address).
 *
 * Deliberately best-effort. The caller's own work is already committed;
 * nothing about the email may change the caller's response, so every failure
 * path here just returns and lets the scheduled delivery pass - the standing
 * backstop - handle it. Without a Cloudflare request context (unit tests,
 * Node preview) there is no waitUntil to extend the lifetime with, and we
 * skip rather than run unowned. The outbox claim/lease fence is what makes
 * racing the cron pass safe.
 */
import { getEmailDeliveryPass } from '@/services/index.ts';

export function deliverOrderEmailsNow(locals: App.Locals, orderId: string): void {
  let pass: ReturnType<typeof getEmailDeliveryPass>;
  try {
    pass = getEmailDeliveryPass();
  } catch {
    return; // No outbox configured at all; the scheduler covers this shape.
  }
  // `?.` is deliberate: callers that are not the adapter (tests, previews)
  // pass a partial context without any locals at all.
  const context = locals?.cfContext;
  if (!context || typeof context.waitUntil !== 'function') return;
  context.waitUntil(
    pass.runForOrder(orderId, new Date()).catch(() => {
      // Swallowed on purpose: a failed immediate send is the cron's problem.
    }),
  );
}
