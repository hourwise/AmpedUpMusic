interface BrowserCheckout {
  eventId: string;
  key: string;
  redirected: boolean;
  finished?: boolean;
}

const LATEST = 'amped:checkout:latest';
const eventKey = (eventId: string) => `amped:checkout:${eventId}`;

export function readCheckout(eventId: string): BrowserCheckout | null {
  const saved = sessionStorage.getItem(eventKey(eventId));
  return saved ? JSON.parse(saved) as BrowserCheckout : null;
}

export function latestCheckout(): BrowserCheckout | null {
  const eventId = sessionStorage.getItem(LATEST);
  return eventId ? readCheckout(eventId) : null;
}

export function rememberCheckout(attempt: BrowserCheckout): void {
  sessionStorage.setItem(eventKey(attempt.eventId), JSON.stringify(attempt));
  sessionStorage.setItem(LATEST, attempt.eventId);
}

export function forgetCheckout(attempt: BrowserCheckout): void {
  if (readCheckout(attempt.eventId)?.key !== attempt.key) return;
  sessionStorage.removeItem(eventKey(attempt.eventId));
  if (sessionStorage.getItem(LATEST) === attempt.eventId) sessionStorage.removeItem(LATEST);
}
