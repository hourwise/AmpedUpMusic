/**
 * AMPED-R1 — the site-level Amped Up checkout switch (`AMPED_CHECKOUT_ENABLED`).
 *
 * Release 1 is promotion-first: every ticket is sold by Amped Up, booked
 * through an external ticketing PROVIDER (Skiddle, Eventbrite, ...), or the gig
 * is promotion only, and Amped Up's own SumUp checkout stays OFF in
 * production until release 2, after staging certification. This module is the
 * single authority for that decision. It reads one Worker var:
 *
 *   AMPED_CHECKOUT_ENABLED  "on"/"true"/"1"/"yes" -> on
 *                           "off"/"false"/"0"/"no" -> off
 *                           unset or unrecognised  -> default by environment
 *
 * The default is environment-derived and fail-closed: `off` when the
 * deployment says it is production, `on` everywhere else. A production Worker
 * that somehow loses the var is still switched off, because the safe state for
 * a promotion-first release is "no payment Amped Up cannot fulfil".
 *
 * WHAT "OFF" MEANS (all enforced at the seams that read `isCheckoutEnabled`):
 *  - the admin cannot choose "Amped Up checkout (SumUp)" for a gig, and a gig
 *    saved in that mode projects publicly as promotion only (`disabled`);
 *  - the public checkout routes answer with `checkout-disabled` before they
 *    touch an order, a reservation or a credential;
 *  - `getCheckout()`, `getSumUpVerification()`, the reconciliation seam and
 *    the discrepancy-detection seam all refuse with
 *    `PaymentConfigurationError`, so no SumUp API call is possible at all;
 *  - the Tickets page lists only external-provider gigs, because an internal
 *    gig projects as promotion only and `listOnSale()` drops those.
 *
 * WHY THE READ IS AT MODULE LOAD
 * Same shape as every other binding in `src/services/index.ts`: a guarded
 * dynamic import of `cloudflare:workers`, which only exists in the Worker
 * runtime. Outside it (Node, Vitest, an Astro build evaluating server code)
 * the import rejects and the settings fall back to `process.env`, which is
 * also what makes the switch directly testable: a test file sets
 * `process.env.AMPED_CHECKOUT_ENABLED` before its first import of this module.
 */

import { DEPLOY_ENV } from '@/lib/environment.ts';

const TRUTHY = ['1', 'true', 'on', 'yes'];
const FALSY = ['0', 'false', 'off', 'no'];

export interface CheckoutSwitchSettings {
  AMPED_CHECKOUT_ENABLED?: string | undefined;
  AMPED_ENV?: string | undefined;
}

/** Pure decision function - everything testable without a runtime. */
export function resolveCheckoutEnabled(settings: CheckoutSwitchSettings): boolean {
  const raw = settings.AMPED_CHECKOUT_ENABLED?.trim().toLowerCase() ?? '';
  if (TRUTHY.includes(raw)) return true;
  if (FALSY.includes(raw)) return false;
  // Unset, empty or unrecognised: production is off by default, everything
  // else is on. The default is deliberately not "the last thing that worked".
  const env = settings.AMPED_ENV?.trim().toLowerCase() || 'development';
  return env !== 'production';
}

async function runtimeSettings(): Promise<CheckoutSwitchSettings> {
  try {
    const runtime = (await import('cloudflare:workers')) as unknown as {
      env?: { AMPED_CHECKOUT_ENABLED?: string; AMPED_ENV?: string };
    };
    if (runtime.env) {
      return {
        AMPED_CHECKOUT_ENABLED: runtime.env.AMPED_CHECKOUT_ENABLED,
        // A Worker always has AMPED_ENV from its environment vars block; the
        // build-time value is only a fallback for an unconfigured runtime.
        AMPED_ENV: runtime.env.AMPED_ENV ?? DEPLOY_ENV,
      };
    }
  } catch {
    // Node/Vitest or an Astro build: no Worker runtime.
  }
  return {
    AMPED_CHECKOUT_ENABLED:
      typeof process !== 'undefined' ? process.env.AMPED_CHECKOUT_ENABLED : undefined,
    AMPED_ENV: DEPLOY_ENV,
  };
}

const SETTINGS: CheckoutSwitchSettings = await runtimeSettings();

/** True when this deployment may run the Amped Up (SumUp) checkout. */
export function isCheckoutEnabled(): boolean {
  return resolveCheckoutEnabled(SETTINGS);
}

/** Customer-facing copy for every blocked checkout response. */
export const CHECKOUT_DISABLED_MESSAGE =
  'Amped Up online checkout is not available on this site. Tickets are sold by Amped Up through the ticketing provider listed on the gig page.';

export const CHECKOUT_DISABLED_CODE = 'checkout-disabled' as const;

/** The shared answer every blocked public checkout route returns. */
export function checkoutDisabledResponse(): Response {
  return new Response(
    JSON.stringify({ ok: false, error: CHECKOUT_DISABLED_CODE, message: CHECKOUT_DISABLED_MESSAGE }),
    {
      status: 503,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    },
  );
}
