/**
 * AMP-R4 — pure logic behind the phone camera check-in screen.
 *
 * Everything here is DOM-free and unit-tested (tests/door-scan.test.ts):
 * the outcome → full-screen view mapping, the vibration/beep choices, and
 * the debounce gate that stops one QR being submitted twice. The camera
 * plumbing itself lives in `src/scripts/door-camera.ts`; the page glues
 * the two together.
 *
 * The mapping is a presentation of the API's existing outcomes — it must
 * never change what an outcome means. Admission rules live in
 * `src/services/tickets/check-in.ts` and are untouched.
 */

/** The check-in API's outcomes, exactly as the server returns them. */
export type CheckInOutcome =
  | 'admitted'
  | 'already_checked_in'
  | 'manual_review_required'
  | 'wrong_event'
  | 'not_eligible'
  | 'invalid_ticket';

/**
 * `undefined` is not an outcome but a door reality: the request failed or
 * returned nothing usable. It gets the same full-screen treatment — the
 * door must never be left looking at a spinner.
 */
export type ScanDisplay = CheckInOutcome | undefined;

export type ScanTone = 'good' | 'danger' | 'warning';

export interface ScanResultView {
  /** green = admitted, red = refused, amber = a human must decide. */
  tone: ScanTone;
  title: string;
  message: string;
  /** Only a genuine admission counts as OK for vibration/beep purposes. */
  ok: boolean;
}

/** How long the full-screen result stays up before scanning resumes. */
export const RESULT_DISMISS_MS = 2500;

/** How long a decoded value is ignored after it was submitted. */
export const DUPLICATE_WINDOW_MS = 4000;

export interface ScanResultExtras {
  /** Original check-in time for an already-used ticket, as returned. */
  checkedInAt?: string | null;
  /** Ticket reference, when the caller has one (manual lookup). */
  reference?: string | null;
  /** Ticket type name, when the caller has one. */
  ticketType?: string | null;
}

/** Details shown under "Admitted" — only what the server actually gave us. */
function admittedDetail(extras: ScanResultExtras): string {
  const bits: string[] = [];
  if (extras.ticketType) bits.push(extras.ticketType);
  if (extras.reference) bits.push(extras.reference);
  return bits.length ? `${bits.join(' · ')} — enjoy the show.` : 'Ticket is valid. Wave them in.';
}

function alreadyUsedDetail(checkedInAt?: string | null): string {
  return checkedInAt
    ? `Already admitted at ${checkedInAt}. Let them through only if the door lead says so.`
    : 'This ticket was admitted before. Let them through only if the door lead says so.';
}

/** Map one API outcome to the full-screen door display. */
export function resultView(outcome: ScanDisplay, extras: ScanResultExtras = {}): ScanResultView {
  switch (outcome) {
    case 'admitted':
      return { tone: 'good', title: 'Admitted', message: admittedDetail(extras), ok: true };
    case 'already_checked_in':
      return { tone: 'danger', title: 'Already used', message: alreadyUsedDetail(extras.checkedInAt), ok: false };
    case 'wrong_event':
      return { tone: 'danger', title: 'Wrong gig', message: 'This ticket belongs to a different event. No admission was made.', ok: false };
    case 'not_eligible':
      return { tone: 'danger', title: 'Not valid', message: 'This order or ticket cannot be admitted. No admission was made. Ask the door lead if it looks wrong.', ok: false };
    case 'invalid_ticket':
      return { tone: 'danger', title: 'Not valid', message: 'We could not match this code to an Amped Up ticket for this gig. Try the code again or search by name below.', ok: false };
    case 'manual_review_required':
      return { tone: 'warning', title: 'Needs the door lead', message: 'This order needs a human decision (refund review). Get the door lead — do not admit on this screen.', ok: false };
    default:
      return { tone: 'danger', title: 'Could not check ticket', message: 'The check-in service could not be reached. Verify with the door lead before letting anyone in.', ok: false };
  }
}

/**
 * Vibration patterns, distinct for OK and not-OK so the door staff can
 * keep the phone in a pocket. A double buzz means "look at the screen".
 */
export function vibrationPattern(ok: boolean): number[] {
  return ok ? [90] : [240, 120, 240];
}

/** Web Audio tones (Hz, duration ms). No audio files, nothing to download. */
export interface ScanBeep {
  frequency: number;
  durationMs: number;
  startDelayMs: number;
}

export function beepPattern(ok: boolean): ScanBeep[] {
  return ok
    ? [{ frequency: 1046, durationMs: 120, startDelayMs: 0 }]
    : [
        { frequency: 233, durationMs: 180, startDelayMs: 0 },
        { frequency: 233, durationMs: 180, startDelayMs: 240 },
      ];
}

export interface ScanGate {
  /** True when a request from this gate is currently in flight. */
  readonly inFlight: boolean;
  /**
   * Whether `value` may be submitted now: never while a request is in
   * flight, and not the same value within the duplicate window.
   */
  shouldSubmit(value: string, atMs?: number): boolean;
  /** Record that `value` is being submitted (arms the debounce window). */
  begin(value: string, atMs?: number): void;
  /** The in-flight request finished. */
  end(): void;
}

/**
 * Debounce gate for decoded QR values. One instance per page; camera and
 * typed/pasted submissions share it, so the same code can never produce
 * two requests however it arrives.
 */
export function createScanGate(
  options: { windowMs?: number; now?: () => number } = {},
): ScanGate {
  const windowMs = options.windowMs ?? DUPLICATE_WINDOW_MS;
  const now = options.now ?? (() => Date.now());
  let lastValue: string | null = null;
  let lastAtMs = 0;
  let inFlight = false;

  return {
    get inFlight() {
      return inFlight;
    },
    shouldSubmit(value, atMs = now()) {
      if (inFlight) return false;
      if (value !== '' && value === lastValue && atMs - lastAtMs < windowMs) return false;
      return true;
    },
    begin(value, atMs = now()) {
      inFlight = true;
      lastValue = value;
      lastAtMs = atMs;
    },
    end() {
      inFlight = false;
    },
  };
}
