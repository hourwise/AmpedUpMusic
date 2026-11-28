/**
 * AMP-R3 — security headers on every response (promotion-first release 1).
 *
 * The Worker answers server-rendered requests; the Workers static-asset
 * layer answers prerendered pages and files before the Worker is ever
 * reached. Both paths must carry the same headers, so the map below is the
 * single definition: `public/_headers` mirrors it for the asset layer (a
 * unit test parses that file and compares, so they cannot drift), and
 * `applySecurityHeaders` puts it on every middleware response.
 *
 * The CSP starts from the release-1 baseline. Two documented additions:
 *  - `https://fonts.googleapis.com` in `style-src` and
 *    `https://fonts.gstatic.com` in `font-src`: the site loads the Archivo
 *    stylesheet and font files from Google Fonts (BaseLayout). Without them
 *    every page renders unstyled.
 *  - Nothing else was found to add. Every fetch and form action in `src/`
 *    is same-origin; scripts are bundled to `/_astro/*` except the inline
 *    JSON-LD blocks, which `'unsafe-inline'` already covers; no `blob:` URLs
 *    are used (admin media previews never create object URLs), so `img-src`
 *    stays without `blob:`.
 *
 * Release 2 note: the SumUp Hosted Checkout origins are deliberately absent.
 * Checkout is switched off in production until release 2; when it returns,
 * the CSP (and `public/_headers`, and the drift test) must be updated
 * together.
 */

/** The shared header map. Keys are the exact header names as sent. */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'Content-Security-Policy': [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    'img-src \'self\' data: https:',
    'font-src \'self\' data: https://fonts.gstatic.com',
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
  ].join('; '),
};

/**
 * AMP-R4 — the one page that may use the camera: the door check-in screen
 * (`/admin/events/[eventId]/check-in`). Door staff scan QR codes with the
 * phone camera on a Cloudflare-Access-protected admin page. Nothing else
 * on the site may touch the camera, so `SECURITY_HEADERS` above keeps
 * `camera=()` and this value is applied only by that page handler.
 *
 * It works because `applySecurityHeaders` keeps a header the handler
 * already set: the page sets `Permissions-Policy` itself and the
 * middleware leaves it alone. `microphone`, `geolocation` and `payment`
 * stay refused. The CSP needs no change: the preview is a `MediaStream`
 * assigned to `video.srcObject`, which is not subject to `media-src`
 * (that directive governs `src=` URLs), and no `blob:` URLs are created.
 */
export const DOOR_SCAN_PERMISSIONS_POLICY =
  'camera=(self), microphone=(), geolocation=(), payment=()';

/** Set the door-scan camera policy on `headers` (used by the check-in page). */
export function applyDoorScanPermissionsPolicy(headers: Headers): void {
  headers.set('Permissions-Policy', DOOR_SCAN_PERMISSIONS_POLICY);
}

/**
 * Return `response` carrying the security headers.
 *
 * - A header the handler already set (for example a stricter CSP) is kept;
 *   only missing ones are added.
 * - A response whose header guard is immutable (`Response.redirect`, whose
 *   `Location` is on the immutable list) is rebuilt as a fresh `Response`
 *   with the same status and body instead of being mutated in place.
 * - Bodies are passed through untouched, so streaming is preserved.
 */
export function applySecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  let changed = false;
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    if (!headers.has(name)) {
      headers.set(name, value);
      changed = true;
    }
  }
  if (!changed) return response;

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText || undefined,
    headers,
  });
}
