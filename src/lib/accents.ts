/**
 * Accent folding for user-facing text matching (AMPED-R5).
 *
 * SQLite's `lower()` is ASCII-only, so `instr(lower(name), 'zoe')` never
 * matches "Zoë" and `ORDER BY lower(name)` files accented names by their
 * raw code points. Anything that compares or sorts people's names must
 * therefore fold BOTH sides in JavaScript, which is what this is for.
 *
 * The fold is the standard one: decompose (NFD), drop combining marks,
 * recompose, lowercase. É -> E, ü -> u, å -> a. It is lossy by design — a
 * search or sort convenience, not a display transform. Never use it to
 * store or render anything.
 */
export function foldAccents(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .normalize('NFC')
    .toLowerCase();
}
