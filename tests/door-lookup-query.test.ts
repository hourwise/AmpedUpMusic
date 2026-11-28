/**
 * AMP-R4 — what the door lookup box accepts.
 *
 * The lookup route refuses anything that is neither an exact reference
 * nor a conservative name/email fragment before the database ever sees
 * it. These tests pin both the accept side (real names and emails) and
 * the refuse side (too short, wildcards, markup, oversized).
 */

import { describe, expect, it } from 'vitest';

import { classifyDoorLookupQuery } from '../src/lib/door-lookup-query.ts';

describe('exact references keep working', () => {
  it('accepts order and ticket references unchanged', () => {
    expect(classifyDoorLookupQuery('AMP-2026-0142')).toEqual({
      mode: 'reference',
      reference: 'AMP-2026-0142',
    });
    expect(classifyDoorLookupQuery('amp-1234')).toEqual({ mode: 'reference', reference: 'amp-1234' });
    expect(classifyDoorLookupQuery('  TKT-99  ')).toEqual({ mode: 'reference', reference: 'TKT-99' });
  });
});

describe('name and email fragments', () => {
  it('accepts a partial name, lowercased and whitespace-collapsed', () => {
    // A bare word classifies as a reference (it could be one); the route
    // falls back to a name search when the reference misses. Multi-word
    // and punctuated fragments classify as search straight away.
    expect(classifyDoorLookupQuery('  Smith ')).toEqual({ mode: 'reference', reference: 'Smith' });
    expect(classifyDoorLookupQuery('smith j')).toEqual({ mode: 'search', query: 'smith j' });
    expect(classifyDoorLookupQuery('VAN  DER Berg')).toEqual({ mode: 'search', query: 'van der berg' });
    expect(classifyDoorLookupQuery("O'Brien")).toEqual({ mode: 'search', query: "o'brien" });
    expect(classifyDoorLookupQuery('N-Dawg 3')).toEqual({ mode: 'search', query: 'n-dawg 3' });
  });

  it('accepts emails and email fragments', () => {
    expect(classifyDoorLookupQuery('Jo@Smith.co.uk')).toEqual({
      mode: 'search',
      query: 'jo@smith.co.uk',
    });
    expect(classifyDoorLookupQuery('smith+door')).toEqual({ mode: 'search', query: 'smith+door' });
  });

  it('accepts non-ASCII names', () => {
    expect(classifyDoorLookupQuery('Łukasz')).toEqual({ mode: 'search', query: 'łukasz' });
    expect(classifyDoorLookupQuery('José Núñez')).toEqual({ mode: 'search', query: 'josé núñez' });
  });

  it('refuses fragments under three characters', () => {
    expect(classifyDoorLookupQuery('ab')).toBeNull();
    expect(classifyDoorLookupQuery('  a  ')).toBeNull();
    expect(classifyDoorLookupQuery(' a ')).toBeNull();
  });

  it('refuses wildcards, markup, quotes and control characters', () => {
    for (const bad of [
      'sm%th',
      'sm_th',
      '<script>',
      'smith"; drop',
      'smith|door',
      'smith*door',
      'smith\tdoor',
      'smith\nend',
      '../etc/passwd',
    ]) {
      expect(classifyDoorLookupQuery(bad), bad).toBeNull();
    }
  });

  it('refuses empty, non-string and oversized input', () => {
    expect(classifyDoorLookupQuery('')).toBeNull();
    expect(classifyDoorLookupQuery('   ')).toBeNull();
    expect(classifyDoorLookupQuery(undefined)).toBeNull();
    expect(classifyDoorLookupQuery(42)).toBeNull();
    expect(classifyDoorLookupQuery('a'.repeat(65))).toBeNull();
  });
});
