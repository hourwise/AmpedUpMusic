import { ConflictError, ValidationError } from '@/lib/validation.ts';

export function refundOperatorAllowed(email: string | undefined, configured: string | undefined): boolean {
  if (!email || !configured) return false;
  return configured.split(',').some((entry) => entry.trim().toLowerCase() === email.toLowerCase());
}

export function createD1RefundRecording(db: D1Database, now = () => new Date()) {
  return async function record(
    orderId: string,
    input: { evidenceReference: string; amountInPence: number },
    operatorEmail: string,
  ): Promise<{ recorded: boolean }> {
    const reference = input.evidenceReference.trim();
    const amount = input.amountInPence;
    if (!/^[A-Za-z0-9_-]{4,100}$/.test(reference) || !Number.isSafeInteger(amount) || amount < 1) {
      throw new ValidationError({ refund: 'Enter a confirmed refund reference and a positive whole number of pence.' });
    }

    // The same D1 transaction records the external evidence, updates order and
    // ticket eligibility, and writes the operator audit. It never calls SumUp.
    const at = now().toISOString();
    const [insert, result] = await db.batch<{ order_id: string; amount_in_pence: number }>([
      db.prepare(`
        insert into manual_refunds (evidence_reference, order_id, amount_in_pence, operator_email, recorded_at)
        select ?1, o.id, ?3, ?4, ?5
        from orders o
        where o.id = ?2 and o.payment_provider = 'sumup' and o.payment_reference is not null
          and o.status in ('paid', 'partially_refunded')
          and (o.status = 'paid' or exists (select 1 from manual_refunds where order_id = o.id))
          and coalesce((select sum(amount_in_pence) from manual_refunds where order_id = o.id), 0)
              + ?3 <= o.total_in_pence
        on conflict (evidence_reference) do nothing
      `).bind(reference, orderId, amount, operatorEmail, at),
      db.prepare('select order_id, amount_in_pence from manual_refunds where evidence_reference = ?1').bind(reference),
      db.prepare(`
        update orders
        set status = case when total_in_pence = (
          select sum(amount_in_pence) from manual_refunds where order_id = ?2
        ) then 'refunded' else 'partially_refunded' end, updated_at = ?4
        where id = ?2 and status in ('paid', 'partially_refunded')
          and exists (select 1 from manual_refunds where evidence_reference = ?1 and order_id = ?2
            and amount_in_pence = ?3)
          and status <> case when total_in_pence = (
            select sum(amount_in_pence) from manual_refunds where order_id = ?2
          ) then 'refunded' else 'partially_refunded' end
      `).bind(reference, orderId, amount, at),
      db.prepare(`
        update tickets set status = 'refunded'
        where order_id = ?2 and status = 'issued'
          and exists (select 1 from orders where id = ?2 and status = 'refunded')
          and exists (select 1 from manual_refunds where evidence_reference = ?1 and order_id = ?2
            and amount_in_pence = ?3)
      `).bind(reference, orderId, amount),
      db.prepare(`
        insert into audit_log (id, actor_email, action, entity_type, entity_id, summary, occurred_at)
        select 'aud_refund_' || evidence_reference, operator_email, 'order.refund_recorded',
               'order', order_id, 'Confirmed external refund recorded', recorded_at
        from manual_refunds where evidence_reference = ?1 and order_id = ?2 and amount_in_pence = ?3
        on conflict (id) do nothing
      `).bind(reference, orderId, amount),
    ]);

    const stored = result?.results[0];
    if (stored?.order_id !== orderId || stored.amount_in_pence !== amount) {
      throw new ConflictError('Refund evidence did not match this order or the amount exceeds its refundable balance.');
    }
    return { recorded: insert?.meta.changes === 1 };
  };
}
