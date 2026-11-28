import type { APIRoute } from 'astro';
import { classifyDoorLookupQuery, PERSON_QUERY_PATTERN } from '@/lib/door-lookup-query.ts';
import { getTicketCheckIn } from '@/services/index.ts';
import { fail, fromError, json, operatorFrom, readJson } from '../../gigs/_respond.ts';

export const POST: APIRoute = async ({ params, locals, request }) => {
  if (!operatorFrom(locals)) return fail(403, 'forbidden');
  if (!params.eventId) return fail(404, 'event-not-found');
  const body = await readJson(request);
  const query = classifyDoorLookupQuery(body?.reference);
  if (!query) return fail(400, 'invalid-reference');

  // POST keeps references, names and emails out of URLs and uses the admin
  // origin guard. AMP-R4: besides an exact reference, a name/email fragment
  // returns paid orders for THIS gig only, at most 20, each with its tickets.
  try {
    if (query.mode === 'reference') {
      const tickets = await getTicketCheckIn().lookup(params.eventId, query.reference);
      // A bare word ("Smith") is both a plausible reference and a plausible
      // name. When the reference misses and the text could be a name, ask
      // the name question too rather than showing the door an empty list.
      if (tickets.length > 0 || !PERSON_QUERY_PATTERN.test(query.reference)) {
        return json({ mode: 'reference', tickets });
      }
      return json({
        mode: 'search',
        orders: await getTicketCheckIn().search(params.eventId, query.reference.toLowerCase()),
      });
    }
    return json({
      mode: 'search',
      orders: await getTicketCheckIn().search(params.eventId, query.query),
    });
  } catch (error) {
    return fromError(error);
  }
};
