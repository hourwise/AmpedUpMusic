/**
 * AMP-R2 — the ticketing provider name behind a gig's booking link.
 *
 * Amped Up is the seller of every ticket; the external service is only the
 * booking platform, so the name shown next to a "Get tickets" button must come
 * from the link itself. Known platforms map to a house style; anything else
 * falls back to the bare hostname, and there is never an invented name.
 */
import { describe, expect, it } from 'vitest';

import { ticketProviderName, ticketProviderNameFor } from '../src/lib/ticket-provider.ts';

describe('ticketProviderName', () => {
  it('names the platforms Amped Up works with', () => {
    const cases: Array<[string, string]> = [
      ['https://www.skiddle.com/whats-on/Manchester/show-123/', 'Skiddle'],
      ['https://skiddle.com/buy/42', 'Skiddle'],
      ['https://www.eventbrite.co.uk/e/a-gig-tickets-999', 'Eventbrite'],
      ['https://www.eventbrite.com/e/a-gig-tickets-999', 'Eventbrite'],
      ['https://eu.tickettailor.com/events/ampedup/42', 'Ticket Tailor'],
      ['https://ticketsource.co.uk/amped-up/first-show', 'TicketSource'],
      ['https://www.fatsoma.com/v/abc123', 'Fatsoma'],
      ['https://dice.fm/event/xyz-a-gig', 'DICE'],
      ['https://www.seetickets.com/event/a-gig/manchester/1234', 'See Tickets'],
      ['https://ticketweb.uk/event/a-gig', 'TicketWeb'],
      ['https://checkout.sumup.com/checkout/abc', 'SumUp'],
      ['https://sumup.co.uk/pay/abc', 'SumUp'],
      ['https://www.gigantic.com/a-gig-tickets', 'Gigantic'],
    ];
    for (const [url, name] of cases) {
      expect(ticketProviderName(url), url).toBe(name);
    }
  });

  it('falls back to the bare hostname without www.', () => {
    expect(ticketProviderName('https://box-office.example.invalid/show')).toBe(
      'box-office.example.invalid',
    );
    expect(ticketProviderName('https://tickets.city-hall.example/night')).toBe(
      'tickets.city-hall.example',
    );
  });

  it('answers undefined for nothing nameable, never a made-up name', () => {
    for (const value of [undefined, null, '', '   ', 'not a url', 'ftp://tickets.example']) {
      expect(ticketProviderName(value), String(value)).toBeUndefined();
    }
  });

  it('is case- and port-insensitive on the host', () => {
    expect(ticketProviderName('https://WWW.SKIDDLE.COM:443/buy/1')).toBe('Skiddle');
  });

  it('does not name a host that merely contains a platform word', () => {
    // A look-alike host is reported as its own hostname, never as Skiddle.
    expect(ticketProviderName('https://skiddle.example.com.evil.invalid/1')).toBe(
      'skiddle.example.com.evil.invalid',
    );
    expect(ticketProviderName('https://notskiddle.example/show')).toBe('notskiddle.example');
  });
});

describe('ticketProviderNameFor', () => {
  it('prefers the public booking link and falls back to the saved link', () => {
    expect(
      ticketProviderNameFor({
        externalBookingHref: 'https://dice.fm/event/1',
        externalTicketUrl: 'https://www.fatsoma.com/v/1',
      }),
    ).toBe('DICE');
    expect(
      ticketProviderNameFor({ externalTicketUrl: 'https://www.fatsoma.com/v/1' }),
    ).toBe('Fatsoma');
    expect(ticketProviderNameFor({})).toBeUndefined();
  });
});
