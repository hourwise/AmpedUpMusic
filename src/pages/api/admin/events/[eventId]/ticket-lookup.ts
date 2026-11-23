import type { APIRoute } from 'astro';
import { getTicketCheckIn } from '@/services/index.ts';
import { fail, fromError, json, operatorFrom, readJson } from '../../gigs/_respond.ts';

export const POST: APIRoute = async ({ params, locals, request }) => {
  if (!operatorFrom(locals)) return fail(403, 'forbidden');
  if (!params.eventId) return fail(404, 'event-not-found');
  const body = await readJson(request);
  const reference = typeof body?.reference === 'string' ? body.reference.trim() : '';
  if (!/^[A-Za-z0-9-]{3,64}$/.test(reference)) return fail(400, 'invalid-reference');

  // POST keeps the reference out of URLs and uses the admin origin guard.
  try {
    return json({ tickets: await getTicketCheckIn().lookup(params.eventId, reference) });
  } catch (error) {
    return fromError(error);
  }
};
