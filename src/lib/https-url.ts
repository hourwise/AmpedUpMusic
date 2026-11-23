/** Parse an ordinary external HTTPS link for display. Never follow it server-side. */
export function parseHttpsUrl(value: string): string | undefined {
  if (!/^https:\/\//i.test(value) || value.length > 2048 || /[\s\\]/.test(value)) return undefined;
  try {
    const url = new URL(value);
    if (url.hostname && !url.username && !url.password) return url.href;
  } catch {
    return undefined;
  }
}
