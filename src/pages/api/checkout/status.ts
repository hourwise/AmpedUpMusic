import type { APIRoute } from 'astro';
import { getCheckoutStatus } from '@/services/index.ts';
import { validCheckoutAttemptKey } from '@/services/orders/service.ts';
import { fail, json } from '../admin/gigs/_respond.ts';
import { checkoutDisabledResponse, isCheckoutEnabled } from '@/services/checkout-switch.ts';

export const GET: APIRoute = async ({ request }) => {
  // AMPED-R1 switch off: say so plainly rather than 404-ing the attempt key.
  if (!isCheckoutEnabled()) return checkoutDisabledResponse();
  // The random key is a bearer capability. Keep it out of URLs, referrers,
  // provider redirects and logs. Order references alone confer no access.
  const key = request.headers.get('Checkout-Attempt');
  if (!validCheckoutAttemptKey(key)) return fail(404, 'not-found');
  try {
    const status = await getCheckoutStatus(key, request.headers.get('Checkout-Resume') === '1');
    return status ? json(status) : fail(404, 'not-found');
  } catch {
    return fail(503, 'status-unavailable');
  }
};
