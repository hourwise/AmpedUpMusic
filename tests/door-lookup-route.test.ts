/**
 * AMP-R4 — the ticket-lookup route in front of the door search.
 *
 * The route is the validation boundary: it must refuse junk before the
 * database is touched, keep POST transport, and dispatch the two query
 * shapes — exact reference (flat ticket list) and name/email fragment
 * (grouped paid orders). The service itself is covered by
 * tests/tickets/door-search.test.ts; here the service is a spy so the
 * handler contract is what is under test.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const lookup = vi.fn(async (_eventId: string, _reference: string) => [
  {
    reference: 'TKT-1', orderReference: 'AMP-1', customerName: 'A Buyer',
    ticketType: 'General Admission', eligibility: 'issued' as const,
  },
]);
const search = vi.fn(async (_eventId: string, _query: string) => [
  {
    orderReference: 'AMP-2', customerName: 'B Groupie', customerEmail: 'b@example.invalid',
    ticketCount: 1,
    tickets: [{ reference: 'TKT-2', ticketType: 'GA', eligibility: 'issued' as const, checkedInAt: null }],
  },
]);

vi.mock('@/services/index.ts', () => ({
  getTicketCheckIn: () => ({ lookup, search }),
}));

const { POST } = await import('../src/pages/api/admin/events/[eventId]/ticket-lookup.ts');

type Handler = (context: {
  params: Record<string, string | undefined>;
  locals: unknown;
  request: Request;
}) => Promise<Response>;

const handler = POST as unknown as Handler;

function post(reference: unknown): Request {
  return new Request('https://amped.test/api/admin/events/evt_1/ticket-lookup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reference }),
  });
}

const locals = { operator: { email: 'door@example.invalid', sub: 'door' } };
const noOperator = { operator: undefined };

async function run(body: unknown, operator: unknown = locals): Promise<Response> {
  return handler({ params: { eventId: 'evt_1' }, locals: operator, request: post(body) });
}

beforeEach(() => {
  lookup.mockClear();
  search.mockClear();
});

describe('AMP-R4 ticket-lookup route', () => {
  it('refuses without a verified operator', async () => {
    const response = await run('smith', noOperator);
    expect(response.status).toBe(403);
    expect(lookup).not.toHaveBeenCalled();
    expect(search).not.toHaveBeenCalled();
  });

  it('refuses junk before touching the database', async () => {
    for (const bad of ['ab', ' ', 'sm%th', '<script>', 'a'.repeat(65), undefined, 42]) {
      const response = await run(bad);
      expect(response.status, String(bad)).toBe(400);
    }
    expect(lookup).not.toHaveBeenCalled();
    expect(search).not.toHaveBeenCalled();
  });

  it('answers an exact reference with the flat ticket list', async () => {
    const response = await run('AMP-1');
    expect(response.status).toBe(200);
    const body = await response.json() as { mode: string; tickets?: unknown[] };
    expect(body.mode).toBe('reference');
    expect(body.tickets).toHaveLength(1);
    expect(lookup).toHaveBeenCalledWith('evt_1', 'AMP-1');
    expect(search).not.toHaveBeenCalled();
  });

  it('answers a name or email fragment with grouped paid orders', async () => {
    const response = await run('groupie b');
    expect(response.status).toBe(200);
    const body = await response.json() as { mode: string; orders?: unknown[] };
    expect(body.mode).toBe('search');
    expect(body.orders).toHaveLength(1);
    expect(search).toHaveBeenCalledWith('evt_1', 'groupie b');
    expect(lookup).not.toHaveBeenCalled();
  });

  it('falls back to a name search when a bare word misses as a reference', async () => {
    lookup.mockResolvedValueOnce([]);
    const response = await run('Smith');
    expect(response.status).toBe(200);
    const body = await response.json() as { mode: string; orders?: unknown[] };
    expect(body.mode).toBe('search');
    expect(body.orders).toHaveLength(1);
    expect(lookup).toHaveBeenCalledWith('evt_1', 'Smith');
    expect(search).toHaveBeenCalledWith('evt_1', 'smith');
  });

  it('tries a miss as a lowercased name fragment too, so the door never sees an error for a plain miss', async () => {
    lookup.mockResolvedValueOnce([]);
    const response = await run('AMP-9999');
    expect(response.status).toBe(200);
    const body = await response.json() as { mode: string };
    // 'AMP-9999' is also a valid person fragment, so the miss falls through
    // to the name search — one extra bounded query, never an error page.
    expect(body.mode).toBe('search');
    expect(search).toHaveBeenCalledWith('evt_1', 'amp-9999');
  });

  it('answers with no-store caching (door data must never be cached)', async () => {
    const response = await run('smith');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });

  it('surfaces service failures as a generic 500', async () => {
    lookup.mockRejectedValueOnce(new Error('d1 exploded'));
    const response = await run('AMP-1');
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain('d1 exploded');
  });
});
