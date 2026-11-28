/**
 * AMP-R4 — what the "Find a ticket without a QR" box accepts.
 *
 * Two shapes of query share one box:
 *  - an exact order or ticket reference (the AMPED-08B behaviour): ASCII
 *    letters, digits and hyphens, 3–64 characters;
 *  - a buyer name or email fragment (at least 3 characters), used for a
 *    bounded contains-search limited to this gig's paid orders.
 *
 * The name/email class is deliberately conservative: letters (any
 * script), digits and a handful of punctuation characters that occur in
 * real names and addresses. Angle brackets, quotes, semicolons, wildcards
 * and control characters are refused — the search itself binds the value
 * as a parameter, so this is defence in depth and a clear boundary, not
 * the only guard. POST-only transport keeps queries out of URLs.
 */

export const REFERENCE_PATTERN = /^[A-Za-z0-9-]{3,64}$/;

/** Name/email fragments: ≥3 chars, safe characters only, no wildcards. */
export const PERSON_QUERY_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N} .,'’@+\-()#]{2,63}$/u;

export type DoorLookupQuery =
  | { mode: 'reference'; reference: string }
  | { mode: 'search'; query: string };

/**
 * Classify raw user input, or return null when it is neither a valid
 * reference nor a valid name/email fragment.
 *
 * A bare letters-only word ("Smith") matches BOTH patterns; it classifies
 * as a reference, and the lookup route falls back to a name search when
 * the exact reference finds nothing — see ticket-lookup.ts.
 */
export function classifyDoorLookupQuery(raw: unknown): DoorLookupQuery | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (value.length < 3 || value.length > 64) return null;
  if (REFERENCE_PATTERN.test(value)) return { mode: 'reference', reference: value };
  if (PERSON_QUERY_PATTERN.test(value)) {
    // Case-insensitive contains: store the lowered, whitespace-collapsed form.
    const query = value.toLowerCase().replace(/\s+/g, ' ');
    if (query.length < 3) return null;
    return { mode: 'search', query };
  }
  return null;
}
