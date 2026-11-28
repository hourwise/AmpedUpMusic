/**
 * AMP-R2 — who sells the ticket, in the copy.
 *
 * The owner's rule: Amped Up Music Promotions sells every ticket and an
 * external service is only the ticketing PROVIDER. These source checks keep
 * that from rotting back into "contact the seller" copy, and keep the
 * owner-approved refund policy (2026-11-28) instead of a placeholder.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = join(root, 'src');

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    return statSync(path).isDirectory() ? sources(path) : [path];
  });
}

const read = (path: string) => readFileSync(path, 'utf8');
const files = sources(src);

describe('customer copy never sends a buyer to a third-party seller', () => {
  it('has no "the seller" phrasing anywhere in src', () => {
    const offenders = files
      .filter((file) => /contact the seller|the seller handles|external ticket seller|external tickets/i.test(read(file)))
      .map((file) => relative(root, file));
    expect(offenders).toEqual([]);
  });

  it('keeps ticket questions on the Amped Up address', () => {
    expect(read(join(src, 'pages', 'gigs', '[slug].astro'))).toMatch(/Ticket questions:/);
    expect(read(join(src, 'pages', 'tickets.astro'))).toMatch(/Ticket questions:/);
  });
});

describe('public booking copy names the platform and keeps Amped Up as the seller', () => {
  it('says Amped Up is the seller and buttons just get tickets', () => {
    const gig = read(join(src, 'pages', 'gigs', '[slug].astro'));
    expect(gig).toMatch(/Tickets for this gig are sold by \{SITE\.name\}/);
    expect(gig).toMatch(/through \{providerName\}/);
    expect(gig).toMatch(/Get tickets on \$\{providerName\}/);
    expect(gig).toMatch(/title="Tickets"/);
    expect(gig).toMatch(/rel="noopener"/);

    for (const component of [
      join(src, 'components', 'events', 'EventCard.astro'),
      join(src, 'components', 'events', 'StickyBuyBar.astro'),
    ]) {
      expect(read(component), relative(root, component)).toContain('Get tickets');
      expect(read(component), relative(root, component)).toContain('via {providerName}');
    }
  });

  it('derives the platform name instead of storing one', () => {
    const project = read(join(src, 'services', 'd1', 'project.ts'));
    expect(project).not.toMatch(/providerName|ticketProviderName/);
    for (const view of ['EventCard.astro', 'EventHero.astro', 'StickyBuyBar.astro']) {
      expect(read(join(src, 'components', 'events', view))).toMatch(/ticketProviderNameFor/);
    }
  });
});

describe('ticket terms are release 1 wording', () => {
  const terms = read(join(src, 'pages', 'ticket-terms.astro'));

  it('puts the sale with Amped Up and the booking with a named platform', () => {
    expect(terms).toMatch(/sold by \{SITE\.name\}/);
    expect(terms).toMatch(/booking platform/i);
    expect(terms).toMatch(/platform’s own terms apply/i);
    expect(terms).toContain('TICKET_INFO_EMAIL');
  });

  it('states the owner-approved refund policy with no draft markers left', () => {
    expect(terms).not.toMatch(/OWNER TO CONFIRM|Not yet agreed|Release 1 draft/i);
    expect(terms).toMatch(/If we cancel a gig/);
    expect(terms).toMatch(/money back in full, including the platform’s booking fee/);
    expect(terms).toMatch(/If a gig is postponed or moved/);
    expect(terms).toMatch(/within 14 days of our announcement/);
    expect(terms).toMatch(/14-day cancellation right for online purchases does\s+not apply/);
  });

  it('does not describe Amped Up tickets that release 1 cannot issue', () => {
    expect(terms).not.toMatch(/we send your tickets by email|our qr code/i);
    // The QR line that exists belongs to the platform's ticket, not ours.
    expect(terms).toMatch(/Your ticket comes from the booking platform/i);
  });
});
