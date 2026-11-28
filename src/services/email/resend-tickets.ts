/**
 * Resend ticket emails to a corrected address (AMPED-R5).
 *
 * The real-world shape of this request: a customer typos their email at
 * checkout, the tickets are fine, only the address is wrong. The operator
 * corrects the order and asks for the confirmation to go to the new address.
 * The same path also resends to the address already on the order (the buyer
 * deleted the email or it went to spam): no correction, a `tickets_resent`
 * audit entry, and a new frozen copy queued as below.
 *
 * What this service guarantees:
 *
 *  - The ORIGINAL delivery row is never touched. Its frozen payload and
 *    immutable idempotency key describe what was actually sent, and must keep
 *    describing it. A resend is a NEW row: a higher version of the same
 *    logical message type, with its own `resend:<n>` idempotency key, so the
 *    provider can never fold it into the first send.
 *  - The new payload is a copy of the frozen original with only the recipient
 *    swapped — same tickets, same references, same credentials, same QR.
 *    Nothing is reissued and nothing is recomputed from live tables, so a
 *    later ticket change can never ride along in a "resend".
 *  - Only a genuinely `paid` order can be resent. Unpaid, cancelled, expired,
 *    refunded and partially refunded orders are refused: a partial refund
 *    changes which tickets are valid, and the frozen payload predates it.
 *  - The order's stored customer email is corrected in the same operation
 *    (that is what the customer expects), with a masked old→new audit entry.
 *    Full addresses never reach server logs, and the audit summary carries
 *    only masked forms.
 *
 * The staging recipient allow-list applies downstream in the transport
 * wrapper, exactly as it does for the original send: this queue is not a
 * bypass. Actual delivery remains the scheduler's outbox job — the claim and
 * lease primitive is what stops the immediate pass and the cron pass from
 * both sending.
 */

import { ConflictError, NotFoundError, ValidationError } from '@/lib/validation.ts';
import type { EmailDeliveryRow } from '@/db/schema.ts';
import {
  canonicalPayloadJson,
  isTicketConfirmationPayload,
  payloadHash,
  ticketConfirmationIdempotencyKey,
  TICKET_CONFIRMATION_MESSAGE_TYPE,
  type TicketConfirmationPayload,
} from './render.ts';
import { createD1EmailDeliveries } from './deliveries.ts';

export interface TicketResendResult {
  deliveryId: string;
  version: number;
  /** True when this request queued a delivery that did not exist before. */
  queued: boolean;
}

export interface TicketResendService {
  resend(orderId: string, newEmail: string, actorEmail: string): Promise<TicketResendResult>;
}

const EMAIL_MAX_LENGTH = 320;
/** Conservative shape check — delivery validity, not RFC completeness. */
const EMAIL_SHAPE = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;

/** `j***@example.com`. Never reversible to the full address. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at <= 0) return '***';
  return `${email[0]}***@${email.slice(at + 1)}`;
}

const defaultId = (prefix: string): string => `${prefix}_${crypto.randomUUID()}`;

const ORDER_SQL = `
  select id, reference, status, customer_email from orders where id = ?1
`;

/** Correct the address only while the order is still exactly `paid`. */
const UPDATE_EMAIL_SQL = `
  update orders set customer_email = ?2, updated_at = ?3
  where id = ?1 and status = 'paid'
`;

const AUDIT_SQL = `
  insert into audit_log (id, actor_email, action, entity_type, entity_id, summary, occurred_at)
  values (?1, ?2, 'order.email_corrected', 'order', ?3, ?4, ?5)
`;

const RESENT_AUDIT_SQL = `
  insert into audit_log (id, actor_email, action, entity_type, entity_id, summary, occurred_at)
  values (?1, ?2, 'order.tickets_resent', 'order', ?3, ?4, ?5)
`;

/** The newest frozen row for the order's ticket confirmation, any version. */
const LATEST_ROW_SQL = `
  select id, order_id, message_type, version, recipient, state, attempt_count,
         provider, provider_message_id, idempotency_key, payload, payload_hash,
         created_at, updated_at
  from email_deliveries
  where order_id = ?1 and message_type = ?2
  order by version desc limit 1
`;

/**
 * Guarded like the original intent insert: the row only ever lands while the
 * order is still `paid` at insert time, and the unique logical index turns
 * concurrent resends into a retry with a higher version, never a duplicate.
 */
const INSERT_RESEND_SQL = `
  insert into email_deliveries (
    id, order_id, message_type, version, recipient, state, attempt_count,
    idempotency_key, payload, payload_hash, created_at, updated_at
  )
  select ?1, o.id, ?7, ?8, ?9, 'pending', 0, ?2, ?3, ?4, ?5, ?5
  from orders o
  where o.id = ?6 and o.status = 'paid'
  on conflict (order_id, message_type, version) do nothing
`;

/** Bounded so two operators clicking at once still both queue, distinctly. */
const VERSION_ATTEMPTS = 4;

export function createD1TicketResend(
  db: D1Database,
  now: () => Date = () => new Date(),
  newId: (prefix: string) => string = defaultId,
): TicketResendService {
  const deliveries = createD1EmailDeliveries(db);

  async function resend(
    orderId: string,
    newEmail: string,
    actorEmail: string,
  ): Promise<TicketResendResult> {
    const email = typeof newEmail === 'string' ? newEmail.trim() : '';
    if (!email || email.length > EMAIL_MAX_LENGTH || !EMAIL_SHAPE.test(email)) {
      throw new ValidationError({ email: 'Enter a valid email address.' });
    }

    const order = await db.prepare(ORDER_SQL).bind(orderId).first<{
      id: string;
      reference: string;
      status: string;
      customer_email: string;
    }>();
    if (!order) throw new NotFoundError('Order not found.');
    if (order.status !== 'paid') {
      throw new ConflictError('Only fully paid orders can have tickets resent.');
    }
    const at = now().toISOString();
    const sameAddress = order.customer_email.toLowerCase() === email.toLowerCase();

    if (sameAddress) {
      // The buyer lost or never saw the email (spam, deleted): send the same
      // tickets again to the address already on the order. Nothing to correct,
      // but the resend is still recorded.
      await db
        .prepare(RESENT_AUDIT_SQL)
        .bind(newId('aud'), actorEmail, orderId, `Tickets resent to ${maskEmail(order.customer_email)}`, at)
        .run();
      return queueResend(orderId, order.customer_email, at);
    }

    const updated = await db
      .prepare(UPDATE_EMAIL_SQL)
      .bind(orderId, email, at)
      .run();
    if (Number(updated.meta.changes ?? 0) !== 1) {
      // The status moved between the read and the write. Re-reads are cheap;
      // guessing is not.
      throw new ConflictError('The order changed before the email could be corrected.');
    }

    // Masked both sides: the audit trail records that the address changed and
    // roughly to where, never a plaintext copy of either full address.
    await db
      .prepare(AUDIT_SQL)
      .bind(
        newId('aud'),
        actorEmail,
        orderId,
        `Ticket email corrected from ${maskEmail(order.customer_email)} to ${maskEmail(email)}`,
        at,
      )
      .run();

    return queueResend(orderId, email, at);
  }

  async function queueResend(
    orderId: string,
    email: string,
    at: string,
  ): Promise<TicketResendResult> {
    const latest = await db
      .prepare(LATEST_ROW_SQL)
      .bind(orderId, TICKET_CONFIRMATION_MESSAGE_TYPE)
      .first<EmailDeliveryRow>();

    if (!latest) {
      // The order was paid and corrected but had never queued a confirmation
      // (e.g. payment landed before the outbox existed). The standard guarded
      // intent insert now creates v1, which will carry the NEW address because
      // it reads the row we just corrected.
      const created = await deliveries.ensureConfirmationIntent(orderId, new Date(at));
      if (created.outcome === 'not_eligible' || !created.deliveryId) {
        throw new ConflictError('Tickets are not finished issuing yet, so there is nothing to resend.');
      }
      return { deliveryId: created.deliveryId, version: 1, queued: created.outcome === 'created' };
    }

    let frozen: unknown;
    try {
      frozen = JSON.parse(latest.payload);
    } catch {
      frozen = null;
    }
    if (!isTicketConfirmationPayload(frozen)) {
      throw new ConflictError('The stored confirmation is unreadable, so it cannot be resent.');
    }

    for (let attempt = 0; attempt < VERSION_ATTEMPTS; attempt += 1) {
      const row = attempt === 0 ? latest : await db
        .prepare(LATEST_ROW_SQL)
        .bind(orderId, TICKET_CONFIRMATION_MESSAGE_TYPE)
        .first<EmailDeliveryRow>();
      if (!row) throw new ConflictError('The stored confirmation disappeared mid-request.');

      // Copy of the frozen original with one field changed. `version` inside
      // the payload stays the template version (always 1); the bumped number
      // belongs to the delivery row, not the message contract.
      const payload: TicketConfirmationPayload = { ...frozen, recipient: email };
      const payloadJson = canonicalPayloadJson(payload);
      const hash = await payloadHash(payloadJson);
      const version = row.version + 1;
      const id = `eml_${orderId}_ticket_confirmation_v${version}`;
      const inserted = await db
        .prepare(INSERT_RESEND_SQL)
        .bind(
          id,
          `${ticketConfirmationIdempotencyKey(orderId)}:resend:${version - 1}`,
          payloadJson,
          hash,
          at,
          orderId,
          TICKET_CONFIRMATION_MESSAGE_TYPE,
          version,
          email,
        )
        .run();
      if (Number(inserted.meta.changes ?? 0) === 1) {
        return { deliveryId: id, version, queued: true };
      }
      // A concurrent resend took this version; loop re-reads the new maximum.
    }

    throw new ConflictError('Resend is already being queued. Try again shortly.');
  }

  return { resend };
}
