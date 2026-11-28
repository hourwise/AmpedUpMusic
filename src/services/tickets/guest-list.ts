/**
 * Printable door guest list (AMPED-R5).
 *
 * One row per ticket for one gig, for the piece of paper taped to the door:
 * buyer name, order reference, ticket reference, ticket type and a status of
 * unused, used (with the time) or refunded. Deliberately NOT on the sheet is
 * the buyer's email - a list that leaves the venue's control must not be a
 * mailing list.
 *
 * Rows come from orders that actually hold stock - `paid` and
 * `partially_refunded` - exactly the statuses whose tickets admission lets
 * through (a refunded ticket within a partially refunded order shows as
 * refunded by its own ticket status). Sorting happens here, in JS, because
 * SQLite's collation cannot do what the door needs: order by the LAST word of
 * the buyer's name, accent-insensitively, so "Élodie Bernard" files under
 * Bernard next to "Alex Bernard" and not at the top of the sheet under É.
 */

export interface GuestListRow {
  customerName: string;
  orderReference: string;
  ticketReference: string;
  ticketType: string;
  /** What the door needs: has this one already come in, or never will? */
  status: 'unused' | 'used' | 'refunded' | 'void';
  /** When the ticket was admitted (status `used`), as an ISO timestamp. */
  usedAt: string | null;
}

export interface GuestListEvent {
  id: string;
  title: string;
  /** ISO timestamp of doors open, for the sheet header. */
  doorsAt: string;
  venueName: string;
}

export interface GuestListResult {
  event: GuestListEvent;
  rows: GuestListRow[];
}

export interface GuestListService {
  /** Null when the gig does not exist. Never throws for an empty list. */
  forEvent(eventId: string): Promise<GuestListResult | null>;
}

interface GuestRow {
  customer_name: string;
  order_reference: string;
  ticket_reference: string;
  ticket_type_name: string;
  ticket_status: TicketAdmissionStatus;
  checked_in_at: string | null;
}

type TicketAdmissionStatus = 'issued' | 'checked_in' | 'void' | 'refunded';

const GUEST_LIST_SQL = `
  select o.customer_name, o.reference as order_reference,
         t.reference as ticket_reference,
         coalesce(oi.ticket_type_name, tt.name) as ticket_type_name,
         t.status as ticket_status, t.checked_in_at
  from tickets t
    join orders o on o.id = t.order_id
    left join order_items oi on oi.id = t.order_item_id
    join ticket_types tt on tt.id = t.ticket_type_id
  where t.event_id = ?1
    and o.status in ('paid', 'partially_refunded')
`;

const EVENT_SQL = `
  select e.id, e.title, e.doors_at, v.name as venue_name
  from events e join venues v on v.id = e.venue_id
  where e.id = ?1
`;

/**
 * Sort key: the LAST word of the name (what a door worker scans for), then
 * the whole name, both accent-folded and lowercased so SQLite's ASCII-only
 * collation never has an opinion of its own.
 */
export function guestListSortKey(name: string): { lastWord: string; name: string } {
  const trimmed = name.trim().replace(/\s+/g, ' ');
  const words = trimmed.split(' ');
  const lastWord = words[words.length - 1] ?? '';
  return { lastWord: foldAccents(lastWord), name: foldAccents(trimmed) };
}

/** É -> E, ü -> u, ı -> i… then lowercase. Deterministic and total. */
export function foldAccents(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .normalize('NFC')
    .toLowerCase();
}

export function createD1GuestList(db: D1Database): GuestListService {
  async function forEvent(eventId: string): Promise<GuestListResult | null> {
    const [eventRow, tickets] = await Promise.all([
      db.prepare(EVENT_SQL).bind(eventId).first<{
        id: string;
        title: string;
        doors_at: string;
        venue_name: string;
      }>(),
      db.prepare(GUEST_LIST_SQL).bind(eventId).all<GuestRow>(),
    ]);
    if (!eventRow) return null;

    const rows: GuestListRow[] = tickets.results.map((row) => ({
      customerName: row.customer_name,
      orderReference: row.order_reference,
      ticketReference: row.ticket_reference,
      ticketType: row.ticket_type_name,
      status:
        row.ticket_status === 'checked_in' ? 'used'
        : row.ticket_status === 'refunded' ? 'refunded'
        : row.ticket_status === 'void' ? 'void'
        : 'unused',
      usedAt: row.ticket_status === 'checked_in' ? row.checked_in_at : null,
    }));

    rows.sort((left, right) => {
      const a = guestListSortKey(left.customerName);
      const b = guestListSortKey(right.customerName);
      if (a.lastWord !== b.lastWord) return a.lastWord < b.lastWord ? -1 : 1;
      if (a.name !== b.name) return a.name < b.name ? -1 : 1;
      if (left.orderReference !== right.orderReference) {
        return left.orderReference < right.orderReference ? -1 : 1;
      }
      return left.ticketReference < right.ticketReference ? -1 : 1;
    });

    return {
      event: {
        id: eventRow.id,
        title: eventRow.title,
        doorsAt: eventRow.doors_at,
        venueName: eventRow.venue_name,
      },
      rows,
    };
  }

  return { forEvent };
}
