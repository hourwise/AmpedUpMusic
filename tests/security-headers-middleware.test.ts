/**
 * AMP-R3 — every middleware response carries the security headers.
 *
 * The middleware is the Worker-side half of the header story: public pages,
 * server-rendered admin pages, API responses, refusals and redirects all
 * leave through it, and the Access logic and its order must survive
 * untouched. `astro:middleware` is a build-time virtual module, so it is
 * stubbed with the identity `defineMiddleware`; nothing else about the
 * middleware is faked — the real Access predicates and guards run.
 */

import { vi, describe, expect, it } from 'vitest';

vi.mock('astro:middleware', () => ({
  defineMiddleware: (fn: unknown) => fn,
}));

const { onRequest } = await import('../src/middleware.ts');
const { SECURITY_HEADERS } = await import('../src/lib/security-headers.ts');

type MiddlewareFn = (
  context: { url: URL; request: Request; locals: Record<string, unknown> },
  next: () => Promise<Response>,
) => Promise<Response>;

const middleware = onRequest as unknown as MiddlewareFn;

async function run(
  url: string,
  init: RequestInit = {},
  next: () => Promise<Response> = async () => new Response('handler'),
): Promise<Response> {
  const request = new Request(url, init);
  return middleware(
    { url: new URL(url), request, locals: {} },
    next,
  );
}

function expectSecurityHeaders(response: Response): void {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    expect(response.headers.get(name), name).toBe(value);
  }
}

describe('AMP-R3 middleware headers', () => {
  it('a public page passes through untouched in logic and gains the headers', async () => {
    const out = await run('https://ampedupmusicpromo.co.uk/privacy/', {}, async () =>
      new Response('<html>ok</html>', { headers: { 'Content-Type': 'text/html' } }),
    );
    expect(out.status).toBe(200);
    expect(out.headers.get('Content-Type')).toBe('text/html');
    expectSecurityHeaders(out);
  });

  it('the 404 response of a public route carries the headers too', async () => {
    const out = await run('https://ampedupmusicpromo.co.uk/nope/', {}, async () =>
      new Response('Not Found', { status: 404 }),
    );
    expect(out.status).toBe(404);
    expectSecurityHeaders(out);
  });

  it('an admin refusal (403, no Access token) carries the headers and never reaches next', async () => {
    let nextCalled = false;
    const out = await run('https://ampedupmusicpromo.co.uk/admin/gigs', {}, async () => {
      nextCalled = true;
      return new Response('should not run');
    });
    expect(out.status).toBe(403);
    expect(nextCalled).toBe(false);
    expectSecurityHeaders(out);
    // The refusal itself is unchanged: opaque, no-store.
    expect(out.headers.get('Cache-Control')).toBe('no-store');
    expect(await out.clone().text()).toBe('Forbidden');
  });

  it('a cross-site admin refusal carries the headers', async () => {
    const out = await run(
      'https://ampedupmusicpromo.co.uk/api/admin/media',
      { method: 'POST', headers: { 'Sec-Fetch-Site': 'cross-site' } },
    );
    expect(out.status).toBe(403);
    expectSecurityHeaders(out);
  });

  it('a redirect from a handler keeps Location and gains the headers (immutable guard)', async () => {
    const out = await run(
      'https://ampedupmusicpromo.co.uk/old-page/',
      {},
      async () => Response.redirect('https://ampedupmusicpromo.co.uk/new/', 301),
    );
    expect(out.status).toBe(301);
    expect(out.headers.get('Location')).toBe('https://ampedupmusicpromo.co.uk/new/');
    expectSecurityHeaders(out);
  });

  it('a CSP set by the handler is kept; the shared one only fills gaps', async () => {
    const out = await run('https://ampedupmusicpromo.co.uk/strict/', {}, async () =>
      new Response('ok', {
        headers: { 'Content-Security-Policy': "default-src 'none'" },
      }),
    );
    expect(out.headers.get('Content-Security-Policy')).toBe("default-src 'none'");
    expect(out.headers.get('X-Frame-Options')).toBe('DENY');
  });
});
