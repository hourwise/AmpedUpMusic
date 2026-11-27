/**
 * Route coverage.
 *
 * Checks that every route named in the navigation, in the governing build plan
 * and in the service layer actually has a page file behind it. This catches
 * the most common scaffold regression - a link in the footer pointing at a
 * page nobody built - without needing a browser.
 */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ADMIN_NAV, FOOTER_LEGAL_NAV, PUBLIC_NAV } from '../src/lib/site.ts';
import { createServices } from '../src/services/index.ts';
import { openEphemeralDatabase } from '../src/db/local.ts';
import { migrate } from '../src/db/migrations.ts';
import { applySeed } from '../src/db/seed.ts';
import type { Services } from '../src/services/contracts.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pages = join(root, 'src', 'pages');

// AMPED-03A: reads come from D1, so these route checks run against a throwaway
// migrated and seeded database rather than a fixture service.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let database: Awaited<ReturnType<typeof openEphemeralDatabase>>;
let services: Services;

beforeAll(async () => {
  database = await openEphemeralDatabase();
  await migrate(database.db);
  await applySeed(database.db);
  services = createServices(database.db);
});

afterAll(async () => {
  await database.dispose();
});

/** Does a route have a page file? Handles index, flat and dynamic routes. */
function routeExists(route: string): boolean {
  const clean = route.replace(/^\/+/, '').replace(/\/+$/, '');
  if (clean === '') return existsSync(join(pages, 'index.astro'));
  return (
    existsSync(join(pages, `${clean}.astro`)) || existsSync(join(pages, clean, 'index.astro'))
  );
}

/** Routes the governing build plan lists as required for V1. */
const PLAN_ROUTES = [
  '/',
  '/gigs',
  '/tickets',
  '/past-gigs',
  '/gallery',
  '/artists',
  '/about',
  '/promote-with-us',
  '/contact',
  '/privacy',
  '/ticket-terms',
  '/accessibility',
];

describe('routes required by the governing build plan', () => {
  it.each(PLAN_ROUTES)('%s has a page', (route) => {
    expect(routeExists(route), `missing page for ${route}`).toBe(true);
  });

  it('has the dynamic event routes', () => {
    expect(existsSync(join(pages, 'gigs', '[slug].astro'))).toBe(true);
    expect(existsSync(join(pages, 'past-gigs', '[slug].astro'))).toBe(true);
    expect(existsSync(join(pages, 'artists', '[slug].astro'))).toBe(true);
  });

  it('has a 404 page', () => {
    expect(existsSync(join(pages, '404.astro'))).toBe(true);
  });
});

describe('navigation links resolve', () => {
  it.each([...PUBLIC_NAV, ...FOOTER_LEGAL_NAV].map((item) => item.href))(
    '%s has a page',
    (href) => {
      expect(routeExists(href), `nav points at ${href} but no page exists`).toBe(true);
    },
  );
});

describe('admin routes resolve', () => {
  it.each(ADMIN_NAV.map((item) => item.href))('%s has a page', (href) => {
    expect(routeExists(href), `admin nav points at ${href} but no page exists`).toBe(true);
  });

  it('has the admin dynamic routes', () => {
    expect(existsSync(join(pages, 'admin', 'gigs', 'new.astro'))).toBe(true);
    expect(existsSync(join(pages, 'admin', 'gigs', '[id].astro'))).toBe(true);
    expect(existsSync(join(pages, 'admin', 'door', '[eventId].astro'))).toBe(true);
  });
});

describe('every seeded event has a reachable page', () => {
  it('routes each slug to a template that exists', async () => {
    const slugs = await services.events.listPublicSlugs();
    expect(slugs.length).toBeGreaterThan(0);
    for (const { slug, isPast } of slugs) {
      const template = isPast ? 'past-gigs' : 'gigs';
      expect(existsSync(join(pages, template, '[slug].astro')), `${slug} -> /${template}`).toBe(
        true,
      );
    }
  });
});

describe('scaffold hygiene', () => {
  it('has generated the placeholder artwork the seeded media points at', async () => {
    const upcoming = await services.events.listUpcoming();
    const withPosters = upcoming.filter((e) => e.posterUrl);
    expect(withPosters.length).toBeGreaterThan(0);
    for (const event of withPosters) {
      const file = join(root, 'public', event.posterUrl!.replace(/^\//, ''));
      expect(existsSync(file), `missing artwork ${event.posterUrl}`).toBe(true);
    }
  });

  it('keeps admin out of the search index', () => {
    // robots.txt is the first line; noindex on the pages is the second.
    // Generated since AMPED-CF-00A so staging can disallow everything.
    const robots = join(root, 'src', 'pages', 'robots.txt.ts');
    expect(existsSync(robots)).toBe(true);
    expect(readFileSync(robots, 'utf8')).toContain('Disallow: /admin');
  });
});


describe('ticket support and customer copy', () => {
  it('routes ticket and promotion enquiries to published mail links', () => {
    const contact = readFileSync(join(pages, 'contact.astro'), 'utf8');
    const promote = readFileSync(join(pages, 'promote-with-us.astro'), 'utf8');
    const footer = readFileSync(join(root, 'src', 'components', 'site', 'SiteFooter.astro'), 'utf8');
    expect(contact).toContain('id="ticket-support"');
    // AMPED-R1: the ticket-info address is one constant in src/lib/site.ts;
    // every mailto must wire to it, so this text assertion follows it there.
    expect(contact).toContain('mailto:${TICKET_INFO_EMAIL}');
    expect(promote).toContain('mailto:${SITE.email}');
    expect(footer).toContain('/contact#ticket-support');
    for (const source of [contact, promote, footer]) expect(source).not.toMatch(/data-mock|<form/);
  });

  it('keeps the no-repeat-payment instruction and avoids unsupported promises', () => {
    for (const file of ['contact.astro', 'checkout/return.astro', 'tickets.astro', 'ticket-terms.astro']) {
      const source = readFileSync(join(pages, file), 'utf8');
      expect(source).toMatch(/please do not pay again/i);
      expect(source).not.toMatch(/refund automatically|within five working days|tickets go back on sale|find your order on the door by name/i);
    }
  });
});
