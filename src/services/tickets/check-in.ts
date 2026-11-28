import { foldAccents } from '@/lib/accents.ts';
import type { TicketTokenService } from './token.ts';

export type CheckInResult =
  | { outcome: 'admitted'; ticketId: string; checkedInAt: string }
  | { outcome: 'already_checked_in'; ticketId: string; checkedInAt: string }
  | { outcome: 'manual_review_required' | 'wrong_event' | 'not_eligible' | 'invalid_ticket' };

/** Explicit V1 order-level admission policy; unknown states fail closed. */
export function admissionOrderPolicy(status: string): 'eligible' | 'manual_review_required' | 'not_eligible' {
  if (status === 'paid') return 'eligible';
  if (status === 'partially_refunded') return 'manual_review_required';
  return 'not_eligible';
}

interface TicketAdmissionRow {
  id: string;
  event_id: string;
  status: string;
  checked_in_at: string | null;
  order_status: string;
  event_status: string;
}

export interface DoorLookupTicket {
  reference: string;
  orderReference: string;
  customerName: string;
  ticketType: string;
  eligibility: 'issued' | 'already_checked_in' | 'manual_review_required' | 'not_eligible';
}

/** AMP-R4: one ticket inside a name/email search result, with its time. */
export interface DoorSearchTicket {
  reference: string;
  ticketType: string;
  eligibility: DoorLookupTicket['eligibility'];
  checkedInAt: string | null;
}

/** AMP-R4: one paid (or refunded) order as the door sees it. */
export interface DoorSearchOrder {
  orderReference: string;
  /** `refunded` orders are shown so the door can say why, never admitted. */
  orderStatus: 'paid' | 'partially_refunded' | 'refunded';
  customerName: string;
  customerEmail: string;
  ticketCount: number;
  tickets: DoorSearchTicket[];
}

function lookupEligibility(blocked: string | undefined): DoorLookupTicket['eligibility'] {
  return blocked === 'already_checked_in' || blocked === 'manual_review_required'
    ? blocked
    : blocked
      ? 'not_eligible'
      : 'issued';
}

const ADMISSION_ROWS = `
  select t.id, t.event_id, t.status, t.checked_in_at, o.status as order_status,
         e.status as event_status
  from tickets t join orders o on o.id = t.order_id join events e on e.id = t.event_id
`;

function admissionBlock(row: TicketAdmissionRow | null, eventId: string): CheckInResult | null {
  if (!row) return { outcome: 'invalid_ticket' };
  if (row.event_id !== eventId) return { outcome: 'wrong_event' };
  const policy = admissionOrderPolicy(row.order_status);
  if (policy === 'manual_review_required') return { outcome: 'manual_review_required' };
  if (policy !== 'eligible' || !['published', 'completed'].includes(row.event_status)) return { outcome: 'not_eligible' };
  if (row.status === 'checked_in' && row.checked_in_at) {
    return { outcome: 'already_checked_in', ticketId: row.id, checkedInAt: row.checked_in_at };
  }
  if (row.status !== 'issued' || row.checked_in_at !== null) return { outcome: 'not_eligible' };
  return null;
}

const CHECK_IN_SQL = `
  update tickets set status = 'checked_in', checked_in_at = ?3
  where id = ?1 and (?2 is null or credential_id = ?2) and event_id = ?4
    and status = 'issued' and checked_in_at is null
    and exists (select 1 from orders o where o.id = tickets.order_id and o.status = 'paid')
    and exists (select 1 from events e where e.id = tickets.event_id and e.status in ('published', 'completed'))
`;

const RECORD_SQL = `
  insert into checkins (id, ticket_id, event_id, operator_email, method, scanned_at)
  select 'chk_' || t.id, t.id, t.event_id, ?4, ?6, ?3
  from tickets t where t.id = ?1 and (?2 is null or t.credential_id = ?2)
    and t.event_id = ?5 and t.status = 'checked_in' and t.checked_in_at = ?3
    and not exists (select 1 from checkins c where c.ticket_id = t.id)
`;

const AUDIT_SQL = `
  insert into audit_log (id, actor_email, action, entity_type, entity_id, summary, occurred_at)
  select 'aud_checkin_' || c.ticket_id, c.operator_email,
         'ticket.checked_in', 'ticket', c.ticket_id, 'Ticket admitted at door', c.scanned_at
  from checkins c where c.ticket_id = ?1 and c.scanned_at = ?2
    and not exists (select 1 from audit_log a
      where a.entity_type = 'ticket' and a.entity_id = c.ticket_id and a.action = 'ticket.checked_in')
`;

export function createD1TicketCheckIn(
  db: D1Database,
  tokens: TicketTokenService,
  now: () => Date = () => new Date(),
) {
  async function scan(token: string, eventId: string, operatorEmail: string): Promise<CheckInResult> {
    const verified = await tokens.verify(token);
    if (verified.outcome !== 'valid') return { outcome: 'invalid_ticket' };
    const row = await db.prepare(ADMISSION_ROWS + ' where t.credential_id = ?1')
      .bind(verified.credentialId).first<TicketAdmissionRow>();
    return admit(row, eventId, operatorEmail, 'qr', verified.credentialId);
  }

  async function lookup(eventId: string, reference: string): Promise<DoorLookupTicket[]> {
    const rows = await db.prepare(`
      select t.id, t.event_id, t.status, t.checked_in_at, o.status as order_status, e.status as event_status,
             t.reference, o.reference as order_reference, o.customer_name, coalesce(oi.ticket_type_name, tt.name) as ticket_type_name
      from tickets t
      join orders o on o.id = t.order_id
      join events e on e.id = t.event_id
      left join order_items oi on oi.id = t.order_item_id
      join ticket_types tt on tt.id = t.ticket_type_id
      where t.event_id = ?1 and (o.reference = ?2 or t.reference = ?2)
      order by t.reference
    `).bind(eventId, reference.trim().toUpperCase()).all<TicketAdmissionRow & {
      reference: string;
      order_reference: string;
      customer_name: string;
      ticket_type_name: string;
    }>();

    return rows.results.map((row) => {
      const blocked = admissionBlock(row, eventId)?.outcome;
      const eligibility = lookupEligibility(blocked);
      return {
        reference: row.reference,
        orderReference: row.order_reference,
        customerName: row.customer_name,
        ticketType: row.ticket_type_name,
        eligibility,
      };
    });
  }

  /**
   * AMP-R4 — name/email contains-search for groups arriving separately.
   * The query arrives already lowercased and character-checked by
   * `classifyDoorLookupQuery`, and is only ever used as a bound
   * parameter, so no SQL wildcard can leak in. Bounded by design: this
   * gig only, orders that hold valid stock only (`paid` and
   * `partially_refunded` — the latter's tickets surface as
   * `manual_review_required`, exactly as at the scanner), plus fully
   * `refunded` orders so the door sees "refunded" rather than "no match"
   * (their tickets are always `not_eligible`), at most 20
   * matched orders scanned out of at most 500 of this gig's orders, and
   * contains — never a scan of the whole orders table.
   *
   * AMP-R5 — matching folds accents on BOTH sides in JavaScript. SQLite's
   * `lower()` is ASCII-only, so `'zoe'` used to miss "Zoë" and `'jose'`
   * miss "josé@example.com" — a name a door worker cannot search for is
   * worse than no search at all. The fold is cheap and the candidate set
   * is this one gig, so it happens here, not in SQL.
   */
  async function search(eventId: string, query: string): Promise<DoorSearchOrder[]> {
    const foldedQuery = foldAccents(query);
    if (!foldedQuery) return []; // nothing a fold survives: match nothing

    const candidates = await db.prepare(`
      select o.id, o.customer_name, o.customer_email
      from orders o
      where o.event_id = ?1 and o.status in ('paid', 'partially_refunded', 'refunded')
      order by o.created_at, o.id
      limit 500
    `).bind(eventId).all<{ id: string; customer_name: string; customer_email: string }>();

    const matchedIds: string[] = [];
    for (const candidate of candidates.results) {
      if (
        foldAccents(candidate.customer_name).includes(foldedQuery) ||
        foldAccents(candidate.customer_email).includes(foldedQuery)
      ) {
        matchedIds.push(candidate.id);
        if (matchedIds.length >= 20) break;
      }
    }
    if (matchedIds.length === 0) return [];

    const rows = await db.prepare(`
      select t.reference, t.event_id, t.status, t.checked_in_at, o.status as order_status,
             e.status as event_status, o.reference as order_reference, o.customer_name,
             o.customer_email, coalesce(oi.ticket_type_name, tt.name) as ticket_type_name
      from tickets t
      join orders o on o.id = t.order_id
      join events e on e.id = t.event_id
      left join order_items oi on oi.id = t.order_item_id
      join ticket_types tt on tt.id = t.ticket_type_id
      where t.order_id in (${matchedIds.map(() => '?').join(', ')})
      order by o.created_at, o.reference, t.reference
    `).bind(...matchedIds).all<TicketAdmissionRow & {
      reference: string;
      order_reference: string;
      customer_name: string;
      customer_email: string;
      ticket_type_name: string;
    }>();

    const orders = new Map<string, DoorSearchOrder>();
    for (const row of rows.results) {
      const blocked = admissionBlock(row, eventId)?.outcome;
      let order = orders.get(row.order_reference);
      if (!order) {
        order = {
          orderReference: row.order_reference,
          orderStatus: row.order_status as DoorSearchOrder['orderStatus'],
          customerName: row.customer_name,
          customerEmail: row.customer_email,
          ticketCount: 0,
          tickets: [],
        };
        orders.set(row.order_reference, order);
      }
      order.ticketCount += 1;
      order.tickets.push({
        reference: row.reference,
        ticketType: row.ticket_type_name,
        eligibility: lookupEligibility(blocked),
        checkedInAt: row.checked_in_at,
      });
    }
    return [...orders.values()];
  }

  async function manual(reference: string, eventId: string, operatorEmail: string): Promise<CheckInResult> {
    const row = await db.prepare(ADMISSION_ROWS + ' where t.event_id = ?1 and t.reference = ?2')
      .bind(eventId, reference.trim().toUpperCase()).first<TicketAdmissionRow>();
    return admit(row, eventId, operatorEmail, 'manual', null);
  }

  async function admit(
    row: TicketAdmissionRow | null,
    eventId: string,
    operatorEmail: string,
    method: 'qr' | 'manual',
    credentialId: string | null,
  ): Promise<CheckInResult> {
    if (!row) return { outcome: 'invalid_ticket' };
    const blocked = admissionBlock(row, eventId);
    if (blocked) return blocked;
    const at = now().toISOString();
    const results = await db.batch([
      db.prepare(CHECK_IN_SQL).bind(row.id, credentialId, at, eventId),
      db.prepare(RECORD_SQL).bind(row.id, credentialId, at, operatorEmail, eventId, method),
      db.prepare(AUDIT_SQL).bind(row.id, at),
    ]);
    if (Number(results[0]?.meta?.changes ?? 0) === 1) {
      return { outcome: 'admitted', ticketId: row.id, checkedInAt: at };
    }

    const current = await db.prepare(ADMISSION_ROWS + ' where t.id = ?1 and (?2 is null or t.credential_id = ?2)')
      .bind(row.id, credentialId).first<TicketAdmissionRow>();
    return admissionBlock(current, eventId) ?? { outcome: 'not_eligible' };
  }

  return { scan, lookup, search, manual };
}
