/**
 * Resend the ticket emails for a paid order to a corrected address (AMPED-R5).
 *
 * POST /api/admin/orders/{orderId}/resend-tickets  { "email": "new@example.com" }
 *
 * Restricted to `canRecordRefunds` operators - the same trusted set allowed to
 * touch money on an order, because this writes to the order too. The admin
 * mutation guard in the middleware has already run for any POST reaching
 * here; the operator check below is the capability check on top.
 *
 * The handler delegates everything interesting to the resend service: the
 * status gate, the masked audit entry, and a brand-new outbox row with its own
 * idempotency key. The response deliberately carries no email address back.
 * A newly queued delivery is then sent straight away through waitUntil.
 */
import type { APIRoute } from 'astro';
import { canRecordRefunds, getTicketResend } from '@/services/index.ts';
import { fail, fromError, json, operatorFrom, readJson } from '../../gigs/_respond.ts';
import { deliverOrderEmailsNow } from '../../../_deliver-now.ts';

export const POST: APIRoute = async ({ params, locals, request }) => {
  const operator = operatorFrom(locals);
  if (!operator || !canRecordRefunds(operator.email)) return fail(403, 'forbidden');
  if (!params.orderId) return fail(404, 'order-not-found');
  const body = await readJson(request);
  const email = typeof body?.email === 'string' ? body.email : '';
  if (!email) return fail(400, 'email-required');
  try {
    const result = await getTicketResend().resend(params.orderId, email, operator.email);
    // Send it now rather than on the next cron tick; best-effort, the
    // scheduled pass remains the backstop.
    if (result.queued) deliverOrderEmailsNow(locals, params.orderId);
    return json({ ok: true, ...result });
  } catch (error) {
    return fromError(error);
  }
};
