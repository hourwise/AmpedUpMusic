import type { APIRoute } from 'astro';
import { getCheckoutStatus } from '@/services/index.ts';
import { validCheckoutAttemptKey } from '@/services/orders/service.ts';
import { fail, json } from '../admin/gigs/_respond.ts';

export const GET: APIRoute = async ({ request }) => {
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
