/**
 * AMP-R4 — pure logic behind the camera check-in screen.
 *
 * The outcome → screen mapping, the vibration/beep choices and the
 * debounce gate run headless here; only the camera hardware path needs a
 * real phone. Nothing in this module may change admission rules — it only
 * decides how each existing API outcome is displayed at the door.
 */

import { describe, expect, it } from 'vitest';

import {
  beepPattern,
  createScanGate,
  DUPLICATE_WINDOW_MS,
  RESULT_DISMISS_MS,
  resultView,
  vibrationPattern,
} from '../src/lib/door-scan.ts';

describe('resultView maps every API outcome to one full screen', () => {
  it('admits green with the ticket details the server actually returned', () => {
    const view = resultView('admitted', { ticketType: 'General Admission', reference: 'TKT-123' });
    expect(view.tone).toBe('good');
    expect(view.title).toBe('Admitted');
    expect(view.ok).toBe(true);
    expect(view.message).toContain('General Admission');
    expect(view.message).toContain('TKT-123');
    // Nothing returned → no invented detail.
    expect(resultView('admitted').message).not.toContain('null');
  });

  it('shows "Already used" in red with the original time', () => {
    const view = resultView('already_checked_in', { checkedInAt: '2026-11-23T20:04:00.000Z' });
    expect(view.tone).toBe('danger');
    expect(view.title).toBe('Already used');
    expect(view.ok).toBe(false);
    expect(view.message).toContain('2026-11-23T20:04:00.000Z');
  });

  it('distinguishes wrong gig from not valid, and both refuse in red', () => {
    const wrong = resultView('wrong_event');
    const invalid = resultView('invalid_ticket');
    const ineligible = resultView('not_eligible');
    expect(wrong.title).toBe('Wrong gig');
    expect(invalid.title).toBe('Not valid');
    expect(ineligible.title).toBe('Not valid');
    for (const view of [wrong, invalid, ineligible]) {
      expect(view.tone).toBe('danger');
      expect(view.ok).toBe(false);
    }
  });

  it('sends manual review to the door lead in amber, never green', () => {
    const view = resultView('manual_review_required');
    expect(view.tone).toBe('warning');
    expect(view.title).toBe('Needs the door lead');
    expect(view.ok).toBe(false);
  });

  it('treats a failed or empty response as its own full screen', () => {
    const view = resultView(undefined);
    expect(view.tone).toBe('danger');
    expect(view.title).toBe('Could not check ticket');
    expect(view.ok).toBe(false);
  });
});

describe('feedback signals', () => {
  it('vibrates with different patterns for OK and not OK', () => {
    const ok = vibrationPattern(true);
    const bad = vibrationPattern(false);
    expect(ok.length).toBeGreaterThan(0);
    expect(bad.length).toBeGreaterThan(0);
    expect(ok).not.toEqual(bad);
  });

  it('beeps one tone for OK and a distinct pattern for not OK', () => {
    const ok = beepPattern(true);
    const bad = beepPattern(false);
    expect(ok).toHaveLength(1);
    expect(bad.length).toBeGreaterThan(1);
    expect(new Set([...ok, ...bad].map((tone) => tone.frequency)).size).toBeGreaterThan(1);
    for (const tone of [...ok, ...bad]) expect(tone.durationMs).toBeGreaterThan(0);
  });

  it('keeps the documented timings', () => {
    expect(RESULT_DISMISS_MS).toBe(2500);
    expect(DUPLICATE_WINDOW_MS).toBe(4000);
  });
});

describe('createScanGate debounce', () => {
  const t0 = 1_000_000;
  const gateOptions = { now: () => t0 };

  it('allows a first submission and blocks while one is in flight', () => {
    const gate = createScanGate(gateOptions);
    expect(gate.shouldSubmit('A', t0)).toBe(true);
    gate.begin('A', t0);
    expect(gate.inFlight).toBe(true);
    expect(gate.shouldSubmit('B', t0)).toBe(false); // any other value too
    gate.end();
    expect(gate.inFlight).toBe(false);
  });

  it('ignores the same value for 4 s after it was submitted', () => {
    const gate = createScanGate(gateOptions);
    gate.begin('A', t0);
    gate.end();
    expect(gate.shouldSubmit('A', t0 + DUPLICATE_WINDOW_MS - 1)).toBe(false);
    expect(gate.shouldSubmit('A', t0 + DUPLICATE_WINDOW_MS)).toBe(true);
  });

  it('still accepts a different value immediately after the window-free finish', () => {
    const gate = createScanGate(gateOptions);
    gate.begin('A', t0);
    gate.end();
    expect(gate.shouldSubmit('B', t0 + 10)).toBe(true);
  });

  it('starts the window again on each repeat of the same value', () => {
    const gate = createScanGate(gateOptions);
    gate.begin('A', t0);
    gate.end();
    gate.begin('A', t0 + DUPLICATE_WINDOW_MS);
    gate.end();
    expect(gate.shouldSubmit('A', t0 + DUPLICATE_WINDOW_MS * 2 - 1)).toBe(false);
  });
});
