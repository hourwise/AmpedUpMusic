/** Protected 08B door mutation. Access + Origin/Fetch-Metadata middleware runs first. */
import type { APIRoute } from 'astro';
import { getTicketCheckIn } from '@/services/index.ts';
import { fail, fromError, json, operatorFrom, readJson } from '../../gigs/_respond.ts';

export const POST: APIRoute = async ({ params, locals, request }) => {
  const operator = operatorFrom(locals);
  if (!operator) return fail(403, 'forbidden');
  const eventId = params.eventId;
  if (!eventId) return fail(404, 'event-not-found');
  const body = await readJson(request);
  const reference = typeof body?.reference === 'string' ? body.reference.trim() : '';
  if (reference && /^[A-Za-z0-9-]{3,64}$/.test(reference) && body?.identityChecked === true &&
      Object.keys(body).every((key) => key === 'reference' || key === 'identityChecked')) {
    try {
      return json({ ok: true, ...await getTicketCheckIn().manual(reference, eventId, operator.email) });
    } catch (error) {
      return fromError(error);
    }
  }
  if (typeof body?.token !== 'string' || body.token.length === 0 || body.token.length > 160) {
    return fail(400, 'invalid-token');
  }
  try {
    const result = await getTicketCheckIn().scan(body.token, eventId, operator.email);
    return json({ ok: true, ...result });
  } catch (error) {
    return fromError(error);
  }
};
