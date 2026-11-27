/**
 * AMP-R2 — the ticketing PROVIDER behind a gig's booking link.
 *
 * The owner's rule (2026-11-27): **Amped Up Music Promotions is always the
 * seller** of every ticket. The external service (Skiddle, Eventbrite, Ticket
 * Tailor, TicketSource, Fatsoma, DICE, See Tickets, ...) is only the
 * ticketing PROVIDER: the booking platform that takes the payment and issues
 * the ticket for that one gig, and it can differ from gig to gig. Customer
 * questions therefore always come to Amped Up (`TICKET_INFO_EMAIL`), never to
 * the provider, and public copy must call the external service a platform,
 * not a seller.
 *
 * The display name is DERIVED from the saved booking URL rather than stored,
 * so release 1 needs no schema change and the admin cannot type a name that
 * contradicts the link. A per-gig override field can be added later; until
 * then this is the only mapping. Pure, synchronous and URL-parse-only: it
 * never fetches.
 */

/** Minimal shape the public components hold; keeps the helper reusable. */
export interface TicketProviderSource {
  externalBookingHref?: string;
  externalTicketUrl?: string;
}

/**
 * Known booking platforms, matched on the DNS LABEL rather than a substring:
 * `ticketsource.co.uk` and `www.skiddle.com` resolve, `notskiddle.example` and
 * a look-alike such as `skiddle.example.com.evil.invalid` do not. A platform
 * label only counts when it sits immediately left of the public suffix, which
 * without a full suffix list means "followed by one or two short alpha labels".
 */
const PROVIDERS: ReadonlyArray<{ label: string; name: string }> = [
  { label: 'skiddle', name: 'Skiddle' },
  { label: 'eventbrite', name: 'Eventbrite' },
  { label: 'tickettailor', name: 'Ticket Tailor' },
  { label: 'ticketsource', name: 'TicketSource' },
  { label: 'fatsoma', name: 'Fatsoma' },
  { label: 'dice', name: 'DICE' },
  { label: 'seetickets', name: 'See Tickets' },
  { label: 'ticketweb', name: 'TicketWeb' },
  { label: 'sumup', name: 'SumUp' },
  { label: 'gigantic', name: 'Gigantic' },
];

const SHORT_LABEL = /^[a-z]{2,6}$/;

/** True when `label` is the platform part of this hostname. */
function isProviderHost(host: string, label: string): boolean {
  const parts = host.split('.');
  const index = parts.lastIndexOf(label);
  if (index < 0) return false;
  const suffixLabels = parts.length - index - 1;
  if (suffixLabels < 1 || suffixLabels > 2) return false;
  return parts.slice(index + 1).every((part) => SHORT_LABEL.test(part));
}

/** Lowercased HTTPS hostname with a leading `www.` removed, or undefined. */
function providerHost(url: string | null | undefined): string | undefined {
  const value = url?.trim();
  if (!value) return undefined;
  try {
    const parsed = new URL(value);
    // A booking link is HTTPS by contract (`parseHttpsUrl`); anything else is
    // not a booking page and gets no name.
    if (parsed.protocol !== 'https:') return undefined;
    const host = parsed.hostname.toLowerCase();
    return host.startsWith('www.') ? host.slice(4) : host || undefined;
  } catch {
    return undefined;
  }
}

/**
 * The booking platform's display name for a gig's booking link: a known
 * platform name where we recognise the host, otherwise the bare hostname
 * (without `www.`), otherwise `undefined` when there is no link worth naming.
 */
export function ticketProviderName(url: string | null | undefined): string | undefined {
  const host = providerHost(url);
  if (!host) return undefined;
  for (const provider of PROVIDERS) {
    if (isProviderHost(host, provider.label)) return provider.name;
  }
  return host;
}

/** The provider name for a gig view, from its public booking link first. */
export function ticketProviderNameFor(event: TicketProviderSource): string | undefined {
  return ticketProviderName(event.externalBookingHref ?? event.externalTicketUrl);
}
