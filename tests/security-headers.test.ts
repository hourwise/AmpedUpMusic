/**
 * AMP-R3 — the shared security-header map is the single source of truth.
 *
 * The static-asset layer never reaches Worker code, so prerendered pages get
 * their headers from `public/_headers`. That file is maintained by hand and
 * would silently drift from `src/lib/security-headers.ts` without this test:
 * parse it and compare every value exactly. The built `dist/client/_headers`
 * (when a build is present) must carry BOTH the `/*` security rule and the
 * adapter's `/_astro/*` Cache-Control rule, because the adapter merges rather
 * than replaces and a regression there would drop one or the other.
 */

import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  SECURITY_HEADERS,
  DOOR_SCAN_PERMISSIONS_POLICY,
  applyDoorScanPermissionsPolicy,
  applySecurityHeaders,
} from '../src/lib/security-headers.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Parse a Cloudflare `_headers` file into blocks: path → header map. */
function parseHeadersFile(text: string): Map<string, Record<string, string>> {
  const blocks = new Map<string, Record<string, string>>();
  let current: Record<string, string> | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (line.trim() === '' || line.trim().startsWith('#')) continue;
    if (/^\S/.test(line)) {
      // A rule line starts at column 0 and carries no colon (a path, not a header).
      expect(line, `rule line: ${line}`).not.toContain(':');
      current = {};
      blocks.set(line.trim(), current);
    } else {
      expect(current, `header line before any rule: ${line}`).not.toBeNull();
      const match = line.trim().match(/^([^:]+):\s*(.*)$/);
      expect(match, `malformed header line: ${line}`).not.toBeNull();
      current![match![1]!.trim()] = match![2]!.trim();
    }
  }
  return blocks;
}

describe('AMP-R3 public/_headers matches the shared header map', () => {
  const blocks = parseHeadersFile(readFileSync(join(root, 'public', '_headers'), 'utf8'));

  it('has exactly one /* rule and no other rules', () => {
    expect([...blocks.keys()]).toEqual(['/*']);
  });

  it('carries every SECURITY_HEADERS value, byte for byte, and nothing else', () => {
    const rule = blocks.get('/*')!;
    expect(Object.keys(rule).sort()).toEqual(Object.keys(SECURITY_HEADERS).sort());
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      // Case-insensitive lookup, exact value: the map is the definition.
      const found = Object.entries(rule).find(
        ([k]) => k.toLowerCase() === name.toLowerCase(),
      );
      expect(found, `missing ${name} in public/_headers`).toBeDefined();
      expect(found![1], `value drift on ${name}`).toBe(value);
    }
  });
});

describe('AMP-R3 built dist/client/_headers keeps both rules', () => {
  const built = join(root, 'dist', 'client', '_headers');
  const builtExists = existsSync(built);

  // Skipped when no build is present (bare `npm run test` before building);
  // `npm run verify` builds first, so the check is live there.
  it.skipIf(!builtExists)(
    'contains the security rule and the adapter Cache-Control rule',
    () => {
      const blocks = parseHeadersFile(readFileSync(built, 'utf8'));
      const paths = [...blocks.keys()];
      expect(paths).toContain('/*');
      expect(paths).toContain('/_astro/*');

      const security = blocks.get('/*')!;
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
        const found = Object.entries(security).find(
          ([k]) => k.toLowerCase() === name.toLowerCase(),
        );
        expect(found![1], `built file drifted on ${name}`).toBe(value);
      }

      const cache = blocks.get('/_astro/*')!;
      const cacheControl = Object.entries(cache).find(
        ([k]) => k.toLowerCase() === 'cache-control',
      );
      expect(cacheControl, 'adapter Cache-Control rule lost').toBeDefined();
      expect(cacheControl![1]).toContain('immutable');
    },
  );
});

describe('AMP-R3 applySecurityHeaders', () => {
  it('adds every header to a plain response', () => {
    const out = applySecurityHeaders(new Response('ok'));
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      expect(out.headers.get(name), name).toBe(value);
    }
    expect(out.status).toBe(200);
  });

  it('keeps a header the handler already set (stricter CSP wins)', () => {
    const handler = new Response('ok', {
      headers: { 'Content-Security-Policy': "default-src 'none'" },
    });
    const out = applySecurityHeaders(handler);
    expect(out.headers.get('Content-Security-Policy')).toBe("default-src 'none'");
    // The rest are still added.
    expect(out.headers.get('X-Content-Type-Options')).toBe('nosniff');
  });

  it('returns the same object when nothing is missing (no pointless clones)', () => {
    const once = applySecurityHeaders(new Response('ok'));
    expect(applySecurityHeaders(once)).toBe(once);
  });

  it('works on an immutable redirect response and preserves status and Location', () => {
    const redirect = Response.redirect('https://ampedupmusicpromo.co.uk/new/', 301);
    // The guard is immutable: mutating it in place would throw.
    expect(() => redirect.headers.set('X-Test', 'x')).toThrow(TypeError);

    const out = applySecurityHeaders(redirect);
    expect(out.status).toBe(301);
    expect(out.headers.get('Location')).toBe('https://ampedupmusicpromo.co.uk/new/');
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      expect(out.headers.get(name), name).toBe(value);
    }
  });

  it('preserves status, status text and body (streams pass through)', async () => {
    const stream = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('chunk-1'));
          controller.close();
        },
      }),
      { status: 404, statusText: 'Not Found' },
    );
    const out = applySecurityHeaders(stream);
    expect(out.status).toBe(404);
    expect(out.statusText).toBe('Not Found');
    expect(await out.text()).toBe('chunk-1');
    expect(out.headers.get('Strict-Transport-Security')).toBe(
      'max-age=31536000; includeSubDomains',
    );
  });
});

/**
 * AMP-R4 — the door check-in page is the only page allowed the camera.
 *
 * The page handler sets `Permissions-Policy` itself (via
 * `applyDoorScanPermissionsPolicy`); `applySecurityHeaders` keeps a header
 * the handler already set, so the door page ships `camera=(self)` while the
 * shared map — and therefore every other response — still says `camera=()`.
 * The static `/_headers` layer is untouched: the check-in page is
 * server-rendered behind Cloudflare Access, never a prerendered asset, so
 * no `_headers` rule for it exists or must be added.
 */
describe('AMP-R4 door camera permission override', () => {
  const checkInPage = readFileSync(
    join(root, 'src', 'pages', 'admin', 'events', '[eventId]', 'check-in.astro'),
    'utf8',
  );

  it('the check-in page response sends camera=(self) and survives applySecurityHeaders', () => {
    // The page really does set the header itself, through the shared helper.
    expect(checkInPage).toContain('applyDoorScanPermissionsPolicy(Astro.response.headers)');

    const doorResponse = new Response('door', { headers: {} });
    applyDoorScanPermissionsPolicy(doorResponse.headers);
    const out = applySecurityHeaders(doorResponse);
    expect(out.headers.get('Permissions-Policy')).toBe(
      'camera=(self), microphone=(), geolocation=(), payment=()',
    );
    expect(out.headers.get('Permissions-Policy')).toBe(DOOR_SCAN_PERMISSIONS_POLICY);
    // Everything else, the CSP included, is the unchanged shared policy.
    // The camera preview needs no CSP change: it is a MediaStream on
    // video.srcObject, which media-src (and default-src) do not govern.
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      if (name === 'Permissions-Policy') continue;
      expect(out.headers.get(name), name).toBe(value);
    }
    expect(DOOR_SCAN_PERMISSIONS_POLICY).not.toBe(SECURITY_HEADERS['Permissions-Policy']);
    // microphone/geolocation/payment stay refused even on the door page.
    for (const feature of ['microphone=()', 'geolocation=()', 'payment=()']) {
      expect(DOOR_SCAN_PERMISSIONS_POLICY).toContain(feature);
    }
  });

  it('every other page keeps camera=() — including the door gig list', () => {
    const otherPages = [
      join(root, 'src', 'pages', 'admin', 'door', 'index.astro'),
      join(root, 'src', 'pages', 'admin', 'door', '[eventId].astro'),
      join(root, 'src', 'layouts', 'DoorLayout.astro'),
    ];
    for (const file of otherPages) {
      expect(readFileSync(file, 'utf8')).not.toContain('applyDoorScanPermissionsPolicy');
    }
    // A response from any of those pages carries the site-wide refusal.
    const out = applySecurityHeaders(new Response('gigs'));
    expect(out.headers.get('Permissions-Policy')).toBe(
      'camera=(), microphone=(), geolocation=(), payment=()',
    );
  });
});
